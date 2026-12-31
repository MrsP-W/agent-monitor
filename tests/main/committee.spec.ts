import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Duplex } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
const until = (check: () => Promise<void> | void) => vi.waitFor(check, { timeout: 6000, interval: 20 })
import { command } from '../command.ts'
import { changeBot, proposal } from '../../src/main/committee-proposal.ts'
import { Committee, validCase } from '../../src/main/committee.ts'
import { committeeCase } from './record-fixture.ts'
import { quietDown } from '../../src/main/record-quiet.ts'
import { roleDefaults } from '../../src/main/roles.ts'
import { maxGroupFileBytes, maxGroupText, roleIds, type AgentQuota, type RolesSnapshot } from '../../src/shared/dispatch.ts'
import { openingText, releaseLine, resumeDoneText, resumeText, canGoWithout, maxNotes, nameProblem, schedule, type CommitteeCase, type Proposal } from '../../src/shared/committee.ts'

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
  roles: roleIds.map(id => ({ id, ...roleDefaults[id], changed: false,
    agent: id.startsWith('claude') ? 'claude' : id.startsWith('agy') ? 'antigravity' : 'codex',
    model: id === 'claude-lead' ? 'opus' : id.startsWith('codex') ? 'alpha' : roleDefaults[id].model })),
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

async function fixture(initial: Record<string, unknown> = {}) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'committee-')))
  const store = join(home, 'committee'), bin = join(home, 'bin')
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
    available: async () => ({ binary: { path: join(bin, 'claude'), revision: '1', directories: [bin] }, state: { agent: 'claude' as const, available: true }, env }) }
  const notify = vi.fn(), state = { now: Date.now(), off: false, closed: [] as string[], supported: true, quotas: [] as AgentQuota[], folders: [] as string[] }
  const changed = vi.fn()
  /** 先后要他定过哪几样：同一轮只算一次，换一轮才算新的。 */
  const asked = new Map<string, string>()
  let gate: Promise<void> | undefined
  const slow = () => { const { promise, resolve } = Promise.withResolvers<void>(); gate = promise; return resolve }
  const requests: unknown[] = [], sockets: Duplex[] = [], words: string[] = []
  const openResearch = () => {
    const socket = new Duplex({ read() {}, write(data, _, done) {
      requests.push(JSON.parse(data.toString()))
      done()
    } })
    sockets.push(socket)
    return socket
  }
  const openPath = vi.fn(async (_dir: string) => ''), openExternal = vi.fn(async (_url: string) => {})
  const findSession = vi.fn<(_dir: string, _refresh: boolean) => Promise<{ id: string; at: number; open: () => Promise<boolean> } | undefined>>(async () => undefined)
  const start = () => {
    const c = new Committee({ home, store, openResearch, sensitiveWords: () => words, shutdownMs: 250, cli, notify, openPath, openExternal, findSession, now: () => state.now, disabled: () => state.off ? ['claude'] : state.closed as never,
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
  return { c, home, bin, store, openPath, openExternal, findSession, requests, sockets, words, wait, start, calls, notify, config, state, changed, slow, asked: () => [...asked.values()] }
}

const ask = { 整理问题: { questions: [{ text: '谁使用', options: ['个人', '团队'] }] } }
const out: AgentQuota = { agent: 'antigravity', state: 'out', resetsAt: Date.now() + 600000, left: 0, window: '5h' }

it('从附件和问题到立项书，三家只读且不互传意见，按岗位、工作量和本人原话校正结果', async () => {
  const { c, store, calls, wait, notify, asked } = await fixture(ask)
  const file = await c.attach({ name: '../演示\\图.txt', bytes: Buffer.from('示例资料') })
  if (typeof file === 'string') throw new Error(file)
  const id = (await c.begin('整理', [file.id]))!
  const item = await wait(id, 'asking'), key = item.questions[0]!.id
  expect(c.waiting()).toMatchObject([{ title: '「整理」有 1 个问题要你答', body: '没选的问题由委员会决定。' }])
  expect(await c.discard(file.id)).toBe(false)
  expect(await c.meet(id, { [key]: '字'.repeat(201) })).toBe(false)
  expect(await c.meet(id, { '../': '团队' })).toBe(false)
  expect(await Promise.all([c.meet(id, { [key]: '团队' }), c.meet(id, {})])).toEqual([true, false])
  const ready = await wait(id, 'ready'), p = ready.proposal!
  expect(ready.answers).toEqual(['团队'])
  expect(ready.seats.find(s => s.agent === 'codex')).toMatchObject({ model: '甲模型', state: 'done' })
  expect(p).toMatchObject({ version: 1, verdict: 'dont', days: { smooth: 4, steady: 7 }, absent: [], changes: [] })
  expect(p.milestones[0]).toMatchObject({ day: 1, fixed: true })
  expect(p.milestones[1]!.day).toBe(4)
  expect(p.bots.map(b => [b.agent, b.model, b.write])).toEqual([['claude', 'opus', true], ['codex', 'alpha', true], ['codex', 'alpha', false]])
  expect(p.spares.map(b => b.kind)).toEqual(['ui', 'routine', 'test', 'copy'])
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
  expect(c.waiting()).toEqual([{ id: `case:${id}:ready:1`, key: 'committee:' + id, title: `「${p.title}」的立项书写好了，等你看`, body: '看过以后，可以批准、提出修改，或者先搁置。', at: expect.any(Number) }])
  expect((await c.read())!.waiting).toEqual([id])
  expect(notify).not.toHaveBeenCalled()
  expect(ready.merger).toBe('claude')
  expect(await c.setBot(id, 'lead', 'remove')).toBe(false)
  expect(await c.setBot(id, 'lead', 'add')).toBe(false)
  expect(await c.setBot(id, 'review', { agent: 'codex', model: 'alpha', effort: 'high' })).toBe(true)
  expect((await wait(id, 'ready')).proposal!.bots[2]).toMatchObject({ agent: 'codex', write: false })
})

it('零问题直接检查额度，等到重启后自动开会，快用完仍能参加', async () => {
  const { c, state, wait, start, calls, notify } = await fixture()
  state.quotas = [out]
  const id = (await c.begin('测试', []))!
  await wait(id, 'waiting')
  expect((await c.read())!.members[2]!.backAt).toBe(out.resetsAt)
  // 默认就等，恢复了自己接着做：只说一声，不算等他处理。
  expect(notify.mock.calls).toEqual([[id, '「测试」在等 Antigravity 的额度恢复', '恢复后自动接着做，不用管它。不想等，点进来可以现在就接着做。', false]])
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
  await wait(id, 'waiting')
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
  await wait(id, 'waiting')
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
  const halted = { title: '「测试」的评估停在半路', body: '这次没评估成，做完的都留着。点「继续汇总」接着做。' }
  expect(c.waiting()).toEqual([{ id: `case:${id}:paused:meeting`, key: 'committee:' + id, ...halted, at: expect.any(Number) }])
  expect((await c.read())!.waiting).toEqual([id])
  expect(notify.mock.calls).toEqual([[id, halted.title, halted.body, true]])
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

it('退出时停掉未交回的进程，重启后不用他点，自己只补那一家', async () => {
  const { c, start, calls, wait, config } = await fixture({ '独立评估agy-ask': '挂起' })
  const id = (await c.begin('测试', []))!
  await wait(id, item => item.seats.filter(s => s.state === 'done').length === 2)
  await until(async () => expect(await calls('独立评估')).toHaveLength(3))
  await c.shutdown()
  await config()
  const next = start()
  await next.initialize()
  expect(next.waiting()).toEqual([])
  await wait(id, 'ready', next)
  expect((await calls('独立评估')).map(row => row.agent).sort()).toEqual(['agy-ask', 'agy-ask', 'claude', 'codex-worker'])
})

it('意见交回一份就给界面一份，连同用时、附件名和每题的回答；停着不计时，重启后都还在', async () => {
  const { c, state, start, store, wait } = await fixture({ ...ask, '独立评估agy-ask': '挂起' })
  const file = await c.attach({ name: '示例.txt', bytes: Buffer.from('示例资料') })
  if (typeof file === 'string') throw new Error(file)
  const id = (await c.begin('整理', [file.id]))!
  // 等他回答的时候没人在做，不计时。
  const asking = await wait(id, 'asking'), key = asking.questions[0]!.id
  expect(asking).toMatchObject({ files: ['示例.txt'], replies: {}, views: {} })
  expect(asking.since).toBeUndefined()
  const began = state.now
  expect(await c.meet(id, { [key]: '团队' })).toBe(true)
  await wait(id, 'meeting')
  state.now += 90_000
  const two = await wait(id, item => item.seats.filter(s => s.state === 'done').length === 2)
  expect(two).toMatchObject({ since: began, replies: { [key]: '团队' }, views: { claude: { opinion: 'claude独立意见', verdict: 'do', scope: '小范围', risks: ['时间不足'], cost: 0 }, codex: { opinion: 'codex-worker独立意见' } } })
  expect(two.views.antigravity).toBeUndefined()
  expect(two.seats.map(s => [s.agent, s.took])).toEqual([['claude', 90_000], ['codex', 90_000], ['antigravity', undefined]])
  await c.shutdown()
  const path = join(store, id, 'case.json'), saved = JSON.parse(await readFile(path, 'utf8'))
  for (const broken of [{ notes: '一句' }, { notes: [{ at: 1, text: '' }] }, { replies: { [key]: 3 } }, { files: [3] }]) expect(validCase({ ...saved, ...broken }, id), JSON.stringify(broken)).toBe(false)
  expect(saved.since).toBeUndefined()
  // 重开后从停下的地方重新计时，交回的还在。
  const old = await wait(id, item => item.since !== undefined, start())
  expect(old.since).toBe(state.now)
  expect(Object.keys(old.views).sort()).toEqual(['claude', 'codex'])
})

it('补充的话：评估前写的三家都读得到；汇总时写的，停下旧的、带上它重新汇总，三家不用重来；修改时也带着；立项书写好以后不再收', async () => {
  const { c, calls, config, start, store, wait } = await fixture(ask)
  const id = (await c.begin('整理', []))!
  await wait(id, 'asking')
  for (const bad of ['', ' ', '字'.repeat(501), 3]) expect(await c.note(id, bad)).toBe(false)
  expect(await c.note('../', '预算不超过一百元')).toBe(false)
  expect(await c.note(id, ' 预算不超过一百元 ')).toBe(true)
  await config({ 汇总立项书: '挂起' })
  expect(await c.meet(id, {})).toBe(true)
  await wait(id, item => item.merging)
  expect(await readFile(join(store, id, 'work', '说明.md'), 'utf8')).toContain('"补充":["预算不超过一百元"]')
  await until(async () => expect(await calls('汇总立项书')).toHaveLength(1))
  // 没存上：不算补充过，正在做的汇总不受影响。
  const [first] = await calls('汇总立项书')
  await chmod(join(store, id), 0o500)
  expect(await c.note(id, '先只做手机版')).toBe(false)
  await chmod(join(store, id), 0o700)
  expect(() => process.kill(first.pid, 0)).not.toThrow()
  await config()
  expect(await c.note(id, '先只做手机版')).toBe(true)
  expect(() => process.kill(first.pid, 0)).toThrow()
  const ready = await wait(id, 'ready')
  expect(ready.notes!.map(note => note.text)).toEqual(['预算不超过一百元', '先只做手机版'])
  expect(ready.trouble).toBeUndefined()
  const merges = await calls('汇总立项书')
  expect(merges).toHaveLength(2)
  expect(merges[0].task).toContain('"补充":["预算不超过一百元"]')
  expect(merges[1].task).toContain('"补充":["预算不超过一百元","先只做手机版"]')
  expect(merges[1].task).toContain('以补充为准')
  expect(await calls('独立评估')).toHaveLength(3)
  expect(await c.note(id, '晚了')).toBe(false)
  await c.shutdown()
  const next = start()
  expect((await wait(id, 'ready', next)).notes).toEqual(ready.notes)
  expect(await next.revise(id, '工期再短一些')).toBe(true)
  await wait(id, item => item.proposal?.version === 2, next)
  expect((await calls('修改立项书'))[0].task).toContain('"补充":["预算不超过一百元","先只做手机版"]')
})

it('没有补充时不向汇总的一家提补充；最多补充十条，停在半路时也能写，继续以后没交的那家读得到', async () => {
  const { c: next, calls, config, store, wait } = await fixture({ '独立评估agy-ask': '失败', '独立评估codex-worker': '失败' })
  const id = (await next.begin('整理', []))!
  await wait(id, item => item.paused, next)
  await config()
  for (let n = 1; n <= maxNotes; n++) expect(await next.note(id, `第 ${n} 句`)).toBe(true)
  expect(await next.note(id, '多出来的一句')).toBe(false)
  // 写补充不等于继续，还要他点。
  const paused = await wait(id, item => item.paused, next)
  expect(paused.notes).toHaveLength(maxNotes)
  expect(paused.since).toBeUndefined()
  expect(await next.carryOn(id)).toBe(true)
  await wait(id, 'ready', next)
  expect(await readFile(join(store, id, 'work', '说明.md'), 'utf8')).toContain('第 10 句')
  const other = (await next.begin('另一件', []))!
  await wait(other, 'ready', next)
  expect((await calls('汇总立项书')).at(-1).task).not.toContain('补充')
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
  expect(c.waiting()).toEqual([{ id: `case:${id}:ready:2:failed`, key: 'committee:' + id, ...failed, at: expect.any(Number) }])
  expect(notify).toHaveBeenLastCalledWith(id, failed.title, failed.body, true)
  // 搁置着的他先不管，名单里没有，没改成只另弹一次。
  expect(await c.shelve(id)).toBe(true)
  expect(await c.revise(id, '搁着也改改')).toBe(true)
  await wait(id, item => item.reviseFailed)
  expect([c.waiting(), (await c.read())!.waiting]).toEqual([[], []])
  expect(notify).toHaveBeenLastCalledWith(id, failed.title, failed.body, false)
  await config({ 修改立项书: '挂起' })
  await c.revise(id, '再试')
  expect((await wait(id, item => item.revising)).reviseFailed).toBeUndefined()
  await c.shutdown()
  // 改到一半退出，重开后自己重做这一次，没做成才要他看。
  expect(JSON.parse(await readFile(join(store, id, 'case.json'), 'utf8'))).toMatchObject({ revising: true, revision: '再试' })
  await config({ 修改立项书: '失败' })
  const next = start(), restored = await wait(id, item => item.reviseFailed, next)
  expect(restored.proposal).toEqual(second.proposal)
  expect(restored.reviseKept).toBe('再试')
  await config()
  await next.shutdown()
  const last = start()
  expect(await last.revise(id, '再试')).toBe(true)
  await last.shutdown()
  expect((await wait(id, item => item.proposal?.version === 3 && !item.revising, start())).reviseFailed).toBeUndefined()
})

it('只允许两个立项同时运行，放弃停进程且只删除自己的目录', async () => {
  const { c, calls, store } = await fixture({ 整理问题: '挂起' })
  const [one, two, three] = await Promise.all(['甲','乙','丙'].map(idea => c.begin(idea, [])))
  expect(three).toBeNull()
  expect((await c.read())!.busy).toBe(true)
  await until(async () => expect(await calls('整理问题')).toHaveLength(2))
  const pid = (await calls('整理问题')).find(row => row.cwd === join(store, one!, 'work')).pid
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
  await wait(id, 'waiting')
  expect(c.waiting()).toEqual([])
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
  const lacking = await wait(id, 'waiting')
  expect(lacking.missing).toEqual(['codex'])
  expect(canGoWithout(lacking)).toBe(true)
  expect(await calls('独立评估')).toHaveLength(3)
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
  expect(asked()).toEqual([])
  await config()
  state.now += minute
  await next.tick()
  await wait(id, 'ready', next)
  expect((await calls('独立评估')).slice(3).map(row => row.agent)).toEqual(['codex-worker', 'codex-worker'])
  expect(asked()).toEqual(['ready'])
})

it('整理问题时额度不明不提前重跑，再次用完静候，正常读数一到立即继续', async () => {
  const { c, state, wait, calls, asked, config } = await fixture({ 整理问题: '额度报错' })
  const id = (await c.begin('测试', []))!
  expect((await wait(id, 'waiting')).missing).toEqual(['claude'])
  state.now += minute
  await c.tick()
  expect((await c.read())!.cases[0]!.stage).toBe('waiting')
  state.now += 29 * minute
  await c.tick()
  await wait(id, 'waiting')
  expect(await calls('整理问题')).toHaveLength(2)
  expect(asked()).toEqual([])
  state.quotas = [{ ...out, agent: 'claude', state: 'ok', left: 80 }]
  state.now += minute
  await c.tick()
  await wait(id, 'waiting')
  expect(await calls('整理问题')).toHaveLength(3)
  expect(asked()).toEqual([])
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
  expect(canGoWithout(await wait(id, 'waiting'))).toBe(false)
  expect(await c.settle(id, 'without')).toBe(false)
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
  expect(canGoWithout(await wait(id, 'waiting'))).toBe(true)
  expect(await c.settle(id, 'without')).toBe(true)
  const lacking = await wait(id, 'waiting')
  expect(lacking).toMatchObject({ missing: ['codex'], merger: 'codex' })
  expect(canGoWithout(lacking)).toBe(false)
  expect(await c.settle(id, 'without')).toBe(false)
  state.now += 30 * minute
  await c.tick()
  await wait(id, 'waiting')
  expect(asked()).toEqual([])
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
  expect(bots.map(b => b.agent)).toEqual(['claude', 'codex', 'codex'])
  state.closed = ['codex']
  expect((await c.read())!.models.codex).toEqual([])
  expect(await c.approve(id, '资料册', (await c.read())!.home)).toBe(false)
  expect(await c.setBot(id, 'review', { agent: 'codex', model: 'alpha', effort: 'high' })).toBe(false)
  for (const kind of ['backend', 'review']) expect(await c.setBot(id, kind, 'remove')).toBe(true)
  for (const kind of ['backend', 'review', 'test']) expect(await c.setBot(id, kind, 'add')).toBe(false)
  expect(await c.setBot(id, 'routine', 'add')).toBe(true)
  const after = (await c.read())!.cases.find(item => item.id === id)!.proposal!
  expect(after.bots.map(b => [b.kind, b.agent])).toEqual([['lead', 'claude'], ['routine', 'antigravity']])
})

it('岗位名不能叫助手的名字，也不能和别的岗位同名，撞上了用这个岗位平常的叫法', () => {
  const names = (backend: string, review: string) => proposal({ ...book, disputes: [], bots: [bot('lead', 'claude', '未知'), { ...bot('backend'), name: backend }, { ...bot('review'), name: review }] }, settings, {}).bots.map(b => b.name)
  expect(names('下单开发', '把关')).toEqual(['lead', '下单开发', '把关'])
  for (const name of ['Codex', 'codex', 'Antigravity', 'Claude Code', 'claude']) expect(names(name, name), name).toEqual(['lead', '核心开发', '审查'])
  expect(names('把关', '把关')).toEqual(['lead', '把关', '审查'])
  expect(() => names('审查', '审查')).toThrow('岗位名称不能重复')
  // 打「@」不分大小写，只差大小写也算同名。
  expect(names('qa', 'QA')).toEqual(['lead', 'qa', '审查'])
  // 也不认空格：只差空格的也算同名，立项书上写的就是以后点的那个名字。
  expect(names('数据 审查', '数据审查')).toEqual(['lead', '数据审查', '审查'])
})

it('补加的岗位和现有的重名时加个数，打「@」还分得开', () => {
  const p = proposal({ ...book, disputes: [], bots: [bot('lead', 'claude', '未知'), { ...bot('backend'), name: '测试' }] }, settings, {})
  expect(changeBot(p, 'test', 'add', settings)).toBe(true)
  expect(p.bots.map(b => b.name)).toEqual(['lead', '测试', '测试2'])
})

it('Codex 清单没读到时仍保留核心开发、审查和测试的默认分工', () => {
  const closed = { ...settings, models: { ...settings.models, codex: [] } }
  const p = proposal({ ...book, disputes: [] }, closed, { antigravity: {} } as never)
  expect([...p.bots, ...p.spares].filter(b => b.agent === 'codex').map(b => b.kind)).toEqual(['backend', 'review', 'test'])
})

it('修改立项书或批准途中关掉 Codex，不会把审查转给别人，也不能带着关掉的助手开工', async () => {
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
  expect(after.proposal!.bots.find(b => b.kind === 'review')?.agent).toBe('codex')
  expect(await c.approve(id, '资料册', home)).toBe(false)
})

it.each([['claude', 'opus', 'default'], ['codex', '', '']])('批准时选的总负责和界面模型写进员工配置（界面用 %s）', async (agent, model, effort) => {
  const { c, id, name, dir, wait } = await building()
  expect(await c.setBot(id, 'lead', { agent: 'claude', model: 'fable', effort: 'default' })).toBe(true)
  expect(await c.setBot(id, 'ui', 'add')).toBe(true)
  expect(await c.setBot(id, 'ui', { agent: agent as 'claude', model, effort })).toBe(true)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  const staff = await readFile(join(dir, '员工配置.md'), 'utf8')
  expect(staff).toContain('fable')
  expect(staff).toContain(model || '按当天的分工')
  expect(staff).not.toContain('alpha')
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

it('修改途中 Claude 额度用完自动交给 Codex。两家都用完就等，恢复了按原话接着改，重启也一样；不等了就用现在这一版', async () => {
  const { c, wait, config, calls, start, state, notify } = await fixture({ 修改立项书claude: '额度报错' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  expect(await c.revise(id, '先修改范围')).toBe(true)
  const second = await wait(id, item => item.proposal?.version === 2)
  expect((await calls('修改立项书')).map(row => row.agent)).toEqual(['claude', 'codex-worker'])
  expect((await calls('修改立项书'))[1].task).toContain('先修改范围')
  const none = { 修改立项书claude: '额度报错', '修改立项书codex-worker': '用完' }
  await config(none)
  const text = '  再修改花费。\n保留范围。'
  notify.mockClear()
  expect(await c.revise(id, text)).toBe(true)
  const held = await wait(id, item => item.reviseWaiting)
  expect(held.reviseWaiting).toEqual(['claude', 'codex'])
  expect(held.proposal).toEqual(second.proposal)
  expect([c.waiting(), c.working()]).toEqual([[], []])
  expect(notify).toHaveBeenCalledTimes(1)
  // 读不到额度时隔半小时再试；都写着用完就一直等。
  await c.tick()
  state.now += 40 * 60_000
  state.quotas = [{ ...out, agent: 'claude' }, { ...out, agent: 'codex' }]
  await c.tick()
  expect(await calls('修改立项书')).toHaveLength(4)
  await c.shutdown()
  const next = start()
  expect((await wait(id, 'ready', next)).reviseWaiting).toEqual(['claude', 'codex'])
  await config()
  state.quotas = [{ ...out, agent: 'claude' }, { ...out, agent: 'codex', state: 'low', left: 40 }]
  await next.tick()
  expect(await wait(id, item => item.proposal?.version === 3, next)).not.toHaveProperty('reviseWaiting')
  expect((await calls('修改立项书')).at(-1)!.task).toContain('再修改花费')
  await config(none)
  expect(await next.revise(id, text)).toBe(true)
  await wait(id, item => item.reviseWaiting, next)
  expect(await next.settle(id, 'without')).toBe(true)
  const stayed = await wait(id, item => !item.revising, next)
  expect([stayed.reviseKept, stayed.reviseFailed, stayed.proposal!.version]).toEqual([text, undefined, 3])
})

it('改版后认不出他选过的那一处，空着请他再选，再改几版也不悄悄换成推荐', async () => {
  const { c, wait, config, store, start } = await fixture()
  const id = (await c.begin('测试', []))!
  const d = (await wait(id, 'ready')).proposal!.disputes[0]!, mine = d.options[1]!
  expect(await c.pick(id, d.id, mine.id)).toBe(true)
  const revised = (...disputes: object[]) => ({ ...book, changes: ['改了'], disputes: disputes.map(more => ({ ...book.disputes[0]!, ...more })) })
  // 原话没变的认得，带回的编号是错的也不管。
  await config({ 修改立项书: revised({ id: crypto.randomUUID(), options: [{ ...option, id: mine.id, recommended: true }, { ...option, id: d.options[0]!.id, title: mine.title, days: 3 }] }) })
  await c.revise(id, '只改工期')
  expect((await wait(id, item => item.proposal?.version === 2)).picks).toEqual({ [d.id]: mine.id })
  // 换了问法就不认，两处的编号对调也一样。
  await config({ 修改立项书: revised({ question: '问法一', id: d.id }, { question: '问法二', id: d.id }) })
  await c.revise(id, '换个问法')
  const third = await wait(id, item => item.proposal?.version === 3), next = third.proposal!.disputes[0]!
  expect(third.picks).toEqual({})
  const { home } = (await c.read())!
  expect(await c.approve(id, '资料册', home)).toBe(false)
  // 还欠着没选就又换问法，照样空着。
  await config({ 修改立项书: revised({ question: '问法三', id: next.id }) })
  await c.revise(id, '再换')
  expect((await wait(id, item => item.proposal?.version === 4)).picks).toEqual({})
  // 重开、问法不变再改一版，还是空着。
  await c.shutdown()
  const again = start()
  expect((await wait(id, 'ready', again)).picks).toEqual({})
  await again.revise(id, '只改工期')
  const last = await wait(id, item => item.proposal?.version === 5, again), open = last.proposal!.disputes[0]!
  expect(last.picks).toEqual({})
  expect(await again.pick(id, open.id, open.options[1]!.id)).toBe(true)
  await again.shutdown()
  // 退回旧版选过再升级：旧版不记谁选的，不是推荐的就是他选的。
  const path = join(store, id, 'case.json')
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), chosen: [] }))
  expect((await wait(id, 'ready', start())).picks).toEqual({ [open.id]: open.options[1]!.id })
})

it('他选过的那一处中间没了又回来、同名却变了价，都空着请他再选，不替他批准收费的', async () => {
  const { c, wait, config, start } = await fixture()
  const id = (await c.begin('测试', []))!
  const d = (await wait(id, 'ready')).proposal!.disputes[0]!, mine = d.options[1]!
  expect(await c.pick(id, d.id, mine.id)).toBe(true)
  const revise = async (to: typeof c, version: number, disputes: object[]) => {
    await config({ 修改立项书: { ...book, cost: 100, changes: ['改了'], disputes } })
    expect(await to.revise(id, '改一下')).toBe(true)
    return await wait(id, item => item.proposal?.version === version, to)
  }
  expect((await revise(c, 2, [])).picks).toEqual({})
  // 重开也记着。
  await c.shutdown()
  const again = start()
  const third = await revise(again, 3, book.disputes), back = third.proposal!.disputes[0]!
  expect(third.picks).toEqual({})
  const { home } = (await again.read())!
  expect(await again.approve(id, '资料册', home)).toBe(false)
  expect(await again.pick(id, back.id, back.options[1]!.id)).toBe(true)
  const dearer = await revise(again, 4, [{ ...book.disputes[0]!, options: [{ ...option, recommended: true }, { ...option, title: back.options[1]!.title, days: 3, cost: 60 }] }])
  expect(dearer.proposal!.disputes[0]!.id).toBe(back.id)
  expect(dearer.picks).toEqual({})
  expect(await again.approve(id, '资料册', home)).toBe(false)
})

it('修改时谁有额度谁来改，已知用完的不叫', async () => {
  const { c, wait, calls, state } = await fixture()
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  state.quotas = [{ ...out, agent: 'claude' }]
  await c.revise(id, '改一')
  await wait(id, item => item.proposal?.version === 2)
  state.quotas = [{ ...out, agent: 'codex' }]
  await c.revise(id, '改二')
  await wait(id, item => item.proposal?.version === 3)
  expect((await calls('修改立项书')).map(row => row.agent)).toEqual(['codex-worker', 'claude'])
})

it('改完了却存不下：不再写着正在修改，原来那版和意见都在，重开后重做这一次', async () => {
  const { c, wait, store, slow, start } = await fixture()
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  const open = slow(), path = join(store, id, 'case.json')
  expect(await c.revise(id, '改一')).toBe(true)
  await rename(path, path + '.备份')
  await mkdir(path)
  open()
  expect(await wait(id, item => item.reviseFailed)).toMatchObject({ reviseKept: '改一', proposal: { version: 1 } })
  expect([c.working(), c.waiting().length]).toEqual([[], 1])
  await rm(path, { recursive: true })
  await rename(path + '.备份', path)
  await c.shutdown()
  await wait(id, item => item.proposal, start())
})

it.each(['meeting', 'revising', 'building'])('旧版恢复完刚换上去就断电，升级后重开：认不出是不是自己开的工，停住等他点（%s）', async kind => {
  const { c, wait, store, home, start, calls } = await fixture()
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  await c.shutdown()
  const path = join(store, id, 'case.json'), item = JSON.parse(await readFile(path, 'utf8')), dir = join(home, '项目')
  const before = (await readFile(join(home, '调用'), 'utf8')).length
  const { proposal, ...rest } = item
  await writeFile(path, JSON.stringify(kind === 'meeting' ? { ...rest, stage: 'meeting', seats: item.seats.map((seat: object) => ({ ...seat, state: 'reading' })), reports: {} }
    : kind === 'revising' ? { ...item, revising: true, revision: '改一' }
    : { ...item, stage: 'building', approved: { at: 1, name: '项目', dir, release: 'ask' }, build: { done: 0 } }))
  const next = start()
  const shown = await wait(id, x => x.paused || x.reviseFailed || x.build?.broken, next)
  await next.tick()
  expect(next.waiting()).toHaveLength(1)
  expect(next.working()).toEqual([])
  expect((await readFile(join(home, '调用'), 'utf8')).length).toBe(before)
  await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(shown.reviseKept).toBe(kind === 'revising' ? '改一' : undefined)
  expect(await calls('整理问题')).toHaveLength(1)
})

it('备份里写着认不得的步骤，也停住等他点', async () => {
  const { c, wait, store, home, start } = await fixture({ 整理问题: '额度报错' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'waiting')
  await c.shutdown()
  const path = join(store, id, 'case.json')
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), resume: 'researching' }))
  await quietDown(home, home)
  expect(await wait(id, 'preparing', start())).toMatchObject({ paused: true, trouble: true })
})

it('他亲手选过的分歧，推荐来回变也不动；没选过的跟着新推荐走', async () => {
  const { c, wait, config } = await fixture()
  const swap = (local: boolean) => ({ ...book, changes: ['换了推荐'], disputes: [{ ...book.disputes[0]!, options: [{ ...option, recommended: local }, { ...option, title: '在线', days: 3, recommended: !local }] }] })
  const chosen = (await c.begin('甲', []))!, left = (await c.begin('乙', []))!
  const d = (await wait(chosen, 'ready')).proposal!.disputes[0]!
  await wait(left, 'ready')
  expect(await c.pick(chosen, d.id, d.options[1]!.id)).toBe(true)
  const name = async (id: string, version: number) => {
    const item = await wait(id, x => x.proposal?.version === version), dispute = item.proposal!.disputes[0]!
    return dispute.options.find(o => o.id === item.picks[dispute.id])!.title
  }
  await config({ 修改立项书: swap(false) })
  for (const id of [chosen, left]) await c.revise(id, '改推荐')
  expect([await name(chosen, 2), await name(left, 2)]).toEqual(['在线', '在线'])
  await config({ 修改立项书: swap(true) })
  for (const id of [chosen, left]) await c.revise(id, '改回来')
  expect([await name(chosen, 3), await name(left, 3)]).toEqual(['在线', '本地'])
})

it('退出后接着做，却写不进记录：不再写着正在评估，计入等他处理，修好点继续', async () => {
  const { c, wait, config, store, start } = await fixture({ 独立评估: '挂起' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'meeting')
  await c.shutdown()
  await config()
  const folders = (await readdir(join(store, id), { recursive: true })).filter(path => path.endsWith('说明.md')), path = join(store, id, folders[0]!)
  await rm(path)
  await mkdir(join(path, '占着'), { recursive: true })
  const next = start()
  expect((await wait(id, item => item.trouble, next)).paused).toBe(true)
  expect(next.waiting()).toHaveLength(1)
  await rm(path, { recursive: true })
  expect(await next.carryOn(id)).toBe(true)
  await wait(id, 'ready', next)
})

it('旧版停着等他选等不等的，换新版后不自己开工，点继续才接着做', async () => {
  const { c, wait, store, start, calls } = await fixture({ '独立评估agy-ask': '用完' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'waiting')
  await c.shutdown()
  const path = join(store, id, 'case.json'), before = (await calls('独立评估')).length
  await writeFile(path, JSON.stringify({ ...JSON.parse(await readFile(path, 'utf8')), stage: 'short' }))
  const next = start()
  expect(await wait(id, 'meeting', next)).toMatchObject({ paused: true, trouble: true })
  await next.tick()
  expect(await calls('独立评估')).toHaveLength(before)
})

it('连续修改不同岗位只更新各自字段，审查只能选 Codex，重启后保留改动，增删以最新名单为准', async () => {
  const { c, wait, start } = await fixture()
  const id = (await c.begin('测试', []))!
  await wait(id, 'ready')
  const choice = { agent: 'claude', model: '', effort: '' }
  expect(await Promise.all([c.setBot(id, 'backend', choice), c.setBot(id, 'review', choice), c.setBot(id, 'test', 'add'),
    c.setBot(id, 'test', choice), c.setBot(id, 'test', 'add')])).toEqual([true, false, true, true, false])
  for (const change of [null, '换人', { ...choice, effort: '无效' }, { ...choice, model: '无效' }, { ...choice, write: true }]) {
    expect(await c.setBot(id, 'review', change)).toBe(false)
  }
  expect(await c.setBot(id, '未知', 'add')).toBe(false)
  expect(await c.setBot(id, 'lead', { agent: 'codex', model: 'alpha', effort: 'high' })).toBe(false)
  await c.shutdown()
  const next = start()
  const p = (await wait(id, 'ready', next)).proposal!
  expect(p.bots.slice(1).map(b => [b.kind, b.agent, b.model, b.write])).toEqual([
    ['backend', 'claude', '', true], ['review', 'codex', 'alpha', false], ['test', 'claude', '', true],
  ])
  expect(await next.setBot(id, 'test', 'remove')).toBe(true)
  expect(await next.setBot(id, 'test', 'remove')).toBe(false)
  expect((await wait(id, 'ready', next)).proposal!.spares.some(b => b.kind === 'test')).toBe(true)
})

async function building(pick = true) {
  const data = await fixture({ 汇总立项书: { ...book, risks: [{ text: '质量下降。', plan: '核对' }], skip: ['不做推送'], goal: '整理 | 资料\n按 *类型* 查找',
    disputes: [{ question: '如何保存', step: 2, options: [{ ...option, recommended: true, days: 1, cost: 2 },
      { ...option, title: '在线', effect: '多端可用', days: 4, cost: 7 }] }] } })
  const { c, home, state, wait } = data
  const gitConfig = join(home, '.gitconfig'), root = join(home, 'Documents'), name = '资料册', dir = join(root, name)
  const identity = '[user]\nname = 测试\nemail = test@example.com\n'
  await mkdir(root)
  await writeFile(gitConfig, identity)
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig)
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL', 'EMAIL']) vi.stubEnv(key, undefined)
  clean.push(async () => { vi.unstubAllEnvs() })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: home } }).trim()
  state.now = new Date(2026, 11, 29, 12).getTime()
  const id = (await c.begin('整理', []))!, ready = await wait(id, 'ready'), dispute = ready.proposal!.disputes[0]!
  if (pick) expect(await c.pick(id, dispute.id, dispute.options[1]!.id)).toBe(true)
  return { ...data, name, dir, git, gitConfig, identity, id, dispute, list: join(root, 'README.md'),
    path: join(data.store, id, 'case.json'), broken: () => wait(id, item => item.build?.broken) }
}

it('搁置后确认两次只建一个项目，先保存批准再逐步通知，日期和费用按所选分歧，只生成交接文件', async () => {
  const { c, name, dir, path, id, git, gitConfig, identity, list, notify, wait, changed, start, state } = await building()
  const table = '开头\r\n|名称|项目|\r\n|---|---|\r\n\r\n| 项目 | 说明 | 日期 |\r\n| :--- | --- | ---: |\r\n| 旧 | a\\|b |  |\r\n'
  const tail = '\r\n项目 | 说明\r\n---|---\r\n末尾'
  await writeFile(list, table + tail)
  expect(await c.shelve(id)).toBe(true)
  const seen: number[] = []
  changed.mockImplementation(() => {
    const item = JSON.parse(readFileSync(path, 'utf8'))
    if (item.build) seen.push(item.build.done)
  })
  expect(await Promise.all([c.approve(id, name, dirname(dir)), c.approve(id, name, dirname(dir))])).toEqual([true, false])
  const built = await wait(id, 'started')
  expect(built.approved).toEqual({ at: state.now, release: 'ask', name, dir, docsAt: state.now })
  expect(built.build).toEqual({ done: 3 })
  expect(seen).toEqual([0, 1, 2, 3])
  // 写好了等他交给 Claude，由提醒名单统一弹，不再另弹一次。
  expect(notify).not.toHaveBeenCalled()
  expect(c.waiting()).toMatchObject([{ id: `case:${id}:handoff`, title: `「${name}」的项目文档写好了` }])
  const product = await readFile(join(dir, '产品说明.md'), 'utf8')
  expect(built.proposal!.milestones.map(m => m.pass)).toEqual(book.milestones.map(m => m.pass))
  expect(product).toContain('## 成功标准\n\n- 找到资料\n\n## 本期做什么')
  const blocks = product.split('   - 验收标准\n').slice(1)
  expect(blocks.map(block => block.split('\n').filter(line => line.startsWith('     - ')).map(line => line.slice(7))))
    .toEqual(book.milestones.map(m => m.pass))
  expect(schedule(built.proposal!, built.picks)).toEqual({ days: [1, 7], waits: [undefined, undefined], smooth: 7, steady: 12, cost: 14 })
  for (const text of ['资料册', '整理 | 资料', '找到资料', '不做推送', '2026年12月30日', '查看样稿', '展示页面',
    '预计完成：2027年1月5日', '最晚完成：2027年1月10日', '如何保存 — 在线（多端可用）', '约 14 元', '质量下降。\n  应对措施：核对', '说明书',
    '已经定过的事', '原想法', '需求有限']) expect(product).toContain(text)
  const rules = await readFile(join(dir, 'AGENTS.md'), 'utf8')
  for (const text of ['只做第一阶段', '用户', '花钱', '删数据', '上线', '对外发消息', '权限', '密钥', '员工配置.md']) expect(rules).toContain(text)
  expect(rules).not.toContain('群')
  expect(await readFile(join(dir, 'CLAUDE.md'), 'utf8')).toBe('@AGENTS.md\n')
  expect(await readFile(join(dir, '.gitignore'), 'utf8')).toContain('.env')
  expect(git('log', '--format=%an <%ae>')).toBe('测试 <test@example.com>')
  expect(git('-c', 'core.quotePath=false', 'ls-tree', '--name-only', 'HEAD').split('\n')).toEqual(['.gitignore', 'AGENTS.md', 'CLAUDE.md', '产品说明.md', '员工配置.md', '项目进度.md'])
  expect(git('status', '--porcelain')).toBe('')
  expect(git('remote')).toBe('')
  expect(await readFile(gitConfig, 'utf8')).toBe(identity)
  expect(await readFile(list, 'utf8')).toBe(table + '| 资料册 | 整理 \\| 资料 按 \\*类型\\* 查找 |  |\r\n' + tail)
  expect(await c.drop(id)).toBe(false)
  state.folders = ['/另一处/项目']
  await c.shutdown()
  expect((await start().read())?.home).toBe(dirname(dir))
})

it('没点过的分歧按推荐定，直接能批准；拒绝没有另一家把关的开发岗位、修改中、无效名称、临时重名和不可用脚本', async () => {
  const { c, id, name, dir, state, dispute, config, bin } = await building(false)
  expect((await c.read())!.cases.find(item => item.id === id)!.picks).toEqual({ [dispute.id]: dispute.options.find(option => option.recommended)!.id })
  expect(await c.setBot(id, 'review', 'remove')).toBe(true)
  expect(await c.setBot(id, 'backend', { agent: 'claude', model: '', effort: '' })).toBe(true)
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
  expect(await c.setBot(id, 'review', 'add')).toBe(true)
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
  expect(initial).toMatchObject({ auto: true, stage: 'building', approved: { dir, name }, build: { done: 0 } })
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

it('退出途中查出文件夹是别人的，重开也不接管；断在建文件夹、里面是空的，认不出是谁的也不接管', async () => {
  const { c, id, name, dir, path, changed, start, wait } = await building()
  changed.mockImplementationOnce(() => { mkdirSync(dir) })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await c.shutdown()
  const saved = JSON.parse(await readFile(path, 'utf8'))
  expect(saved.build).toEqual({ done: 0, broken: 'occupied' })
  const next = start()
  await next.tick()
  expect((await next.read())!.cases[0]!.build).toEqual({ done: 0, broken: 'occupied' })
  await next.shutdown()
  await writeFile(path, JSON.stringify({ ...saved, auto: true, build: { done: 0, broken: 'quit' } }))
  const last = start()
  await wait(id, item => item.build?.broken === 'occupied', last)
  expect(await readdir(dir)).toEqual([])
})

it('缺少提交身份断在规则，重开只提交生成的文件并保留手改内容；一列表头不多写列', async () => {
  const { c, id, name, dir, gitConfig, git, identity, start, list, broken, wait, path } = await building()
  await writeFile(list, '|项目|\n|---|')
  await writeFile(gitConfig, '')
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toEqual({ done: 1, broken: 'identity' })
  expect(c.waiting()).toEqual([{ id: `case:${id}:broken:1:identity`, key: 'committee:' + id, title: `「${name}」没建成，停在半路`, body: '打开看看停在哪一步，处理好以后点「继续创建」。', at: expect.any(Number) }])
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

it('创建中退出，重启后不用他点，自己从断点接着建，重做已完成的提交和清单也只有一份', async () => {
  const { c, id, name, dir, path, changed, start, git, list, wait } = await building()
  const table = '项目 | 说明\n--- | ---\n'
  await writeFile(list, table)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  await c.shutdown()
  const saved = JSON.parse(await readFile(path, 'utf8'))
  saved.stage = 'building'
  const previous = await readFile(list, 'utf8')
  expect(previous).toBe(table + '| 资料册 | 整理 \\| 资料 按 \\*类型\\* 查找 |\n')
  saved.build = { done: 1 }
  // 开工时就会写下的。
  saved.auto = true
  await writeFile(path, JSON.stringify(saved))
  const next = start()
  await wait(id, 'started', next)
  expect(await readFile(list, 'utf8')).toBe(previous)
  expect(git('rev-list', '--count', 'HEAD')).toBe('1')
})

it('确认位置改变时拒绝并通知刷新，文件夹已移走但会话还在用该目录时也拒绝', async () => {
  const { c, id, dir, name, changed, state } = await building()
  state.folders = [join(dirname(dir), '另一个位置', '项目')]
  changed.mockClear()
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
  expect(changed).toHaveBeenCalled()
  state.folders = [dir]
  expect(await c.checkName(name, id)).toBe('taken')
  expect(await c.approve(id, name, dirname(dir))).toBe(false)
})

it('磁盘无法保存中断状态时仍通知界面，修复后可直接继续', async () => {
  const { c, id, dir, name, path, wait, broken, changed } = await building()
  changed.mockImplementationOnce(() => {
    renameSync(path, path + '.备份')
    mkdirSync(path)
  })
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await broken()).build).toMatchObject({ broken: 'other' })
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
  // 文件先建好、编号后写进去，读到空的就再等。
  const pid = await vi.waitFor(async () => { const n = Number(await readFile(join(home, '钩子'), 'utf8')); expect(n).toBeGreaterThan(0); return n }, { timeout: 4000 })
  const start = Date.now()
  expect(await c.shelve(other)).toBe(true)
  await c.shutdown()
  expect(Date.now() - start).toBeLessThan(2500)
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u))
  expect(JSON.parse(await readFile(path, 'utf8')).build).toEqual({ done: 1, broken: 'quit' })
})

it('读得出 7.4.0 和更早的记录：已开工的算交接过，没建完的从写文档接着做，只等确认调研的转过去', () => {
  const old = (stage: 'building' | 'started', done: number, step: number | undefined = 0) => { const item = committeeCase('started'); return { ...item, stage, approved: { ...item.approved, step, key: 'dir:/shop/网店' }, build: { done } } }
  const started = old('started', 5)
  expect(validCase(started, started.id)).toBe(true)
  expect(started).toMatchObject({ build: { done: 3 }, approved: { handoff: { openedAt: 1 } } })
  expect(started.approved).not.toHaveProperty('step')
  // 存成新格式再读，不再改一遍。
  const again = structuredClone(started)
  expect(validCase(again, again.id)).toBe(true)
  expect(again).toEqual(started)
  for (const [done, now] of [[0, 0], [1, 1], [2, 1], [3, 1], [4, 1]]) {
    const item = old('building', done!)
    expect([validCase(item, item.id), item.build.done]).toEqual([true, now])
  }
  // 新格式里建到一半的不动。
  const fresh = { ...committeeCase('started'), stage: 'building' as const, build: { done: 2 } }
  expect([validCase(fresh, fresh.id), fresh.build.done]).toEqual([true, 2])
  const asking = { ...committeeCase('asking'), research: { question: '有没有现成的', deep: false, state: 'draft' } }
  expect([validCase(asking, asking.id), asking.stage]).toEqual([true, 'confirming'])
  // 没有草稿、草稿坏了的，回去重新拟。
  for (const research of [undefined, { question: '', deep: false, state: 'draft' }]) {
    const item = { ...committeeCase('asking'), research }
    expect([validCase(item, item.id), item.stage]).toEqual([true, 'scoping'])
  }
})

it('旧版已结项的项目改立项书再批准，原来的验收记录和结项时间还在', async () => {
  const { c, id, name, dir, path, wait, start } = await building()
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  await c.shutdown()
  const saved = JSON.parse(await readFile(path, 'utf8'))
  const former = { ...saved.approved, key: 'dir:' + dir, step: 1, progress: { passed: [{ step: 0, at: 5, digest: 'a', lines: ['能搜到'] }], started: {}, closedAt: 9 } }
  await writeFile(path, JSON.stringify({ ...saved, approved: former, build: { done: 5 } }))
  const next = start()
  expect((await wait(id, 'started', next)).approved).not.toHaveProperty('progress')
  expect(await next.back(id)).toBe(true)
  expect(await next.approve(id, name, dirname(dir))).toBe(true)
  expect(await wait(id, 'started', next)).not.toHaveProperty('formerApproval')
  expect(JSON.parse(await readFile(path, 'utf8')).formerApproval).toEqual(former)
})

it('换岗只提交员工配置，批准原稿和其他暂存内容不动，手改后拒绝覆盖', async () => {
  const { c, id, name, dir, wait, git, start } = await building()
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  await writeFile(join(dir, '其他'), '另有修改')
  git('add', '其他')
  const choice = { agent: 'claude', model: 'fable', effort: 'default' }
  expect(await c.setProjectBot(id, 'lead', choice)).toBe('ok')
  expect(git('-c', 'core.quotePath=false', 'diff', '--name-only', 'HEAD~', 'HEAD')).toBe('员工配置.md')
  expect(git('-c', 'core.quotePath=false', 'diff', '--cached', '--name-only')).toBe('其他')
  const file = join(dir, '员工配置.md')
  expect(await readFile(file, 'utf8')).toContain('fable')
  await c.shutdown()
  const next = start(), item = await wait(id, 'started', next)
  expect(item.proposal!.bots[0]!.model).toBe('opus')
  expect(item.approved!.bots![0]!.model).toBe('fable')
  await writeFile(file, '用户分工')
  expect(await next.setProjectBot(id, 'lead', { ...choice, model: 'opus' })).toBe('edited')
  expect(await readFile(file, 'utf8')).toBe('用户分工')
  expect((await next.read())!.cases[0]!.approved).toMatchObject({ kept: ['员工配置.md'], bots: item.approved!.bots })
})

it('开工后停下来等他的，文档里一写就进名单、一直留着、不弹提醒，不再等他就不在了；读到的不写进立项记录，也不去翻会话', async () => {
  const { c, id, name, dir, wait, state, findSession, path, changed } = await building(), file = join(dir, '项目进度.md'), minute = 60_000
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  const write = async (text: string, at = state.now) => { await writeFile(file, text); await utimes(file, new Date(at), new Date(at)) }
  const stage = (n: number, status: string, done = '') => `## 第 ${n} 阶段：阶段${n}\n\n- 状态：${status}\n- 做完：${done}\n`
  const look = async () => { const { cases, waiting } = (await c.read())!; return [cases[0]!.progress, waiting, c.waiting()] as const }
  // 还没交给 Claude 的，不去读。
  await write(stage(1, '等验收'))
  expect((await look())[0]).toBeUndefined()
  findSession.mockImplementation(async () => ({ id: 'claude:项目会话', open: async () => true }))
  expect(await c.handoff(id)).toBe('existing')
  findSession.mockClear()
  await write(stage(1, '等验收', '2026-12-29') + stage(2, '未开始'))
  const [progress, listed, waiting] = await look()
  expect(progress).toMatchObject({ stages: [{ n: 1, state: '等验收' }, { n: 2 }] })
  expect([listed, waiting]).toEqual([[id], [{ id: `case:${id}:check:1`, key: 'committee:' + id, quiet: true, session: 'claude:项目会话', at: new Date(2026, 11, 29).getTime(), title: `「${name}」第 1 阶段做完了，等你验收`, body: expect.any(String) }]])
  changed.mockClear()
  await c.look()
  expect(changed).not.toHaveBeenCalled()
  // 停多久都留着。
  state.now += 40 * 24 * 60 * minute
  expect(await look()).toMatchObject([{}, [id], [{ quiet: true }]])
  await write('## 在等用户\n\n- 登录后台\n' + stage(1, '已验收') + stage(2, '进行中'))
  expect((await look())[2]).toMatchObject([{ id: `case:${id}:await:登录后台`, title: `「${name}」在等你：登录后台`, at: state.now }])
  await write('## 在等用户\n\n- 登录后台\n- 选颜色\n' + stage(1, '进行中'))
  expect((await look())[2]).toMatchObject([{ title: `「${name}」有 2 件事在等你` }])
  await write('## 在等用户\n\n无\n' + stage(1, '进行中'))
  expect(await look()).toMatchObject([{ waits: [] }, [], []])
  await rm(file)
  expect((await look()).slice(0, 2)).toEqual([{ stages: [] }, []])
  // 会话记录加起来很大，每分钟翻一遍会拖慢整台电脑。
  expect(findSession).not.toHaveBeenCalled()
  expect(await readFile(path, 'utf8')).not.toMatch(/progress|登录后台/u)
})

it('草稿发到了别处、认不出会话，进度文档却动过：重新打开时接着做，不从第一阶段说起', async () => {
  const { c, id, name, dir, wait, openExternal, findSession } = await building(), file = join(dir, '项目进度.md')
  const sent = () => decodeURIComponent(String(openExternal.mock.lastCall![0]).split('&q=')[1]!)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  expect(await c.handoff(id)).toBe('opened')
  await c.read()
  await c.handoff(id)
  expect(sent()).toBe(openingText({ name }))
  await writeFile(file, '## 第 1 阶段：样稿\n\n- 状态：已验收\n\n## 第 2 阶段：上线\n\n- 状态：进行中\n')
  await c.read()
  await c.handoff(id)
  expect(sent()).toBe(resumeText(name))
  // 点「办好了」要新开会话的，回话一起填好；不是文档里在等他的事就不打开。
  await writeFile(file, '## 在等用户\n\n- 2026-01-31 起：登录后台\n\n## 还没了结\n\n无\n\n## 第 1 阶段：样稿\n\n- 状态：进行中\n')
  await c.read()
  openExternal.mockClear()
  expect(await c.handoff(id, '删掉所有文件')).toBe('failed')
  expect(openExternal).not.toHaveBeenCalled()
  expect(await c.handoff(id, '2026-01-31 起：登录后台')).toBe('opened')
  expect(sent()).toBe(resumeDoneText(name, '2026-01-31 起：登录后台'))
  expect(sent()).not.toContain('等我确认再继续')
  // 有原来的会话：他要去粘贴的，只许打开认得准的；平时照旧。
  const open = vi.fn(async (exact: boolean) => exact ? 'tab' as const : true)
  findSession.mockResolvedValue({ id: 'claude:项目会话', at: 0, open })
  expect(await c.handoff(id, '2026-01-31 起：登录后台')).toBe('tab')
  expect(await c.handoff(id)).toBe('existing')
  expect(open.mock.calls).toEqual([[true], [false]])
})

it('交接按目录查主会话，两次同时打开只处理一次，草稿等到会话出现才算接手，退回再批准保留交接', async () => {
  const { c, id, name, dir, wait, state, openExternal, openPath, findSession, dispute, git } = await building()
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  expect(openExternal).not.toHaveBeenCalled()
  expect(await c.openFolder(dir)).toBe(false)
  expect(await c.openFolder(id)).toBe(true)
  expect(openPath).toHaveBeenCalledExactlyOnceWith(dir)
  findSession.mockResolvedValue({ id: 'claude:打不开', at: 0, open: async () => false })
  expect(await c.handoff(id)).toBe('failed')
  expect((await c.read())!.cases[0]!.approved).not.toHaveProperty('handoff')
  expect(openExternal).not.toHaveBeenCalled()
  findSession.mockResolvedValue(undefined)
  openExternal.mockRejectedValueOnce(new Error('未安装'))
  expect(await c.handoff(id)).toBe('failed')
  expect((await c.read())!.cases[0]!.approved).not.toHaveProperty('handoff')
  openExternal.mockClear()
  expect(await Promise.all([c.handoff(id), c.handoff(id)])).toEqual(['opened', 'opened'])
  expect(openExternal).toHaveBeenCalledExactlyOnceWith('claude://code/new?folder=' + encodeURIComponent(dir) + '&q=' + encodeURIComponent(openingText({ name })))
  expect((await c.read())!.cases[0]!.approved!.handoff).toEqual({ openedAt: state.now })
  const open = vi.fn(async () => true)
  findSession.mockResolvedValue({ id: 'claude:项目会话', at: 0, open })
  const handoff = { openedAt: state.now, session: 'claude:项目会话' }
  expect((await c.read())!.cases[0]!.approved!.handoff).toEqual(handoff)
  expect(open).not.toHaveBeenCalled()
  expect(await c.handoff(id)).toBe('existing')
  expect(findSession).toHaveBeenLastCalledWith(dir, true, undefined)
  expect(open).toHaveBeenCalledOnce()
  expect(await c.back(id)).toBe(true)
  state.now += 100
  await c.pick(id, dispute.id, dispute.options[0]!.id)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  expect((await wait(id, 'started')).approved).toMatchObject({ dir, handoff })
  expect(git('show', 'HEAD:产品说明.md')).toContain('如何保存 — 本地')
  await writeFile(join(dir, '.git/monitor-case'), '其他立项')
  expect(await c.openFolder(id)).toBe(false)
  expect(await c.handoff(id)).toBe('failed')
})

it.each(['', '没提交', '已提交'])('退回后改了立项书再用原名批准，产品说明和员工配置换成新的，用户改过的文件保留 %s', async edited => {
  const { c, id, name, dir, git, broken, wait, dispute } = await building()
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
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
    expect(after).toContain('如何保存 — 本地')
  }
  expect(git('status', '--porcelain')).toBe(edited === '没提交' ? 'M "' + git('ls-files', '--', '产品说明.md').replaceAll('"', '') + '"' : '')
  expect((await c.read())!.cases[0]!.approved!.kept).toEqual(edited ? ['产品说明.md'] : undefined)
})

it.each(['写规则', '记清单', '退出'])('创建中断也能退回，改完用原名接回同一个文件夹，沿用最新内容：%s', async at => {
  const { c, id, name, dir, git, gitConfig, identity, list, start, broken, wait, dispute, state } = await building()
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
})

it.each([false, true])('接回后又断在写规则，再退回仍能用原名，接回的还是同一个目录（中途自己改过文件：%s）', async edited => {
  const { c, id, name, dir, git, gitConfig, identity, broken, wait, dispute } = await building()
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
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
    expect(text).toContain('如何保存 — 本地')
    expect(git('status', '--porcelain')).toBe('')
  }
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

it('接回后断在写规则，修好直接继续，项目里不留下像是撤回的暂存', async () => {
  const { c, id, name, dir, git, gitConfig, identity, broken, wait, dispute } = await building()
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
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
  const mine = { agent: 'codex', model: 'alpha', effort: 'high' }
  expect(await c.setBot(id, 'review', mine)).toBe(true)
  await config({ 修改立项书: { ...book, disputes: [], bots: [bot('lead', 'claude', 'opus'), bot('backend'), { ...bot('review'), ...mine }], done: [...book.done, '检查'], changes: ['增加检查'] } })
  const kept = settings.models.codex
  settings.models.codex = []
  try {
    expect(await c.revise(id, '加一条成功标准')).toBe(true)
    const next = (await wait(id, item => item.proposal?.version === 2)).proposal!
    expect(next.bots.find(b => b.kind === 'review')).toMatchObject(mine)
    expect(next.bots.filter(b => b.changed)).toEqual([])
    expect(next.changes).toEqual(['增加检查'])
  } finally { settings.models.codex = kept }
})

it('改立项书时纠正旧审查人并交代原因，换模型后只标记改过的岗位', () => {
  const plain = { ...book, disputes: [], changes: ['改名'] }
  const old = proposal(plain, settings, {})
  const revised = proposal(plain, settings, {}, old)
  expect(revised.changes).toEqual(['改名'])
  expect(revised.bots.some(b => b.changed)).toBe(false)
  const previous = bot('review', 'antigravity', 'gemini-4-carbon')
  Object.assign(old.bots[2]!, previous)
  const next = proposal({ ...plain, bots: [...book.bots.slice(0, 2), previous] }, settings, {}, old)
  expect(next.bots.map(b => b.agent)).toEqual(['claude', 'codex', 'codex'])
  expect(next.bots.map(b => b.changed)).toEqual([undefined, undefined, true])
  expect(next.changes[1]).toContain('review由 Antigravity 换成 Codex')
  const local = structuredClone(settings)
  local.models.codex = [{ id: '新型号', name: '新模型', efforts: ['high'] }]
  const gone = proposal(plain, local, {}, next)
  expect(gone.bots[2]).toMatchObject({ agent: 'codex', model: '新型号', changed: true })
  expect(gone.changes).toContain('review的模型由 alpha 换成 新模型，因为原来的模型已不在清单里。')
})

it('立项书生成、备选、手动改派和项目改派均排除脚本不认的审查模型', async () => {
  const bad = { id: 'other', name: '其他', efforts: ['high'] }
  const local = structuredClone(settings)
  local.models.antigravity.unshift(bad)
  local.roles.find(r => r.id === 'agy-read')!.model = bad.id
  const candidate = bot('review', 'antigravity', bad.id)
  for (const bots of [[book.bots[0], candidate], [book.bots[0]]]) {
    const p = proposal({ ...book, disputes: [], bots }, local, { antigravity: {} } as never)
    expect.soft([...p.bots, ...p.spares].find(b => b.kind === 'review')!.model).toBe('alpha')
  }
  const { c, id, name, dir, wait } = await building()
  Reflect.get(c, 'options').roles.read = async () => local
  const choice = { agent: candidate.agent, model: candidate.model, effort: candidate.effort }
  expect.soft(await c.setBot(id, 'review', choice)).toBe(false)
  expect(await c.setBot(id, 'review', { ...choice, model: 'gemini-4-carbon' })).toBe(false)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  expect(await c.setProjectBot(id, 'review', choice)).toBe('failed')
})

it('没有专用角色的岗位生成和修改时沿用默认分工', () => {
  const ui = bot('ui')
  const input = { ...book, disputes: [], bots: [...book.bots, ui] }
  const p = proposal(input, settings, {})
  expect(p.bots.at(-1)).toMatchObject({ agent: 'codex', model: '', effort: '' })
  const revised = proposal({ ...input, bots: p.bots, changes: ['更新'] }, settings, {}, p)
  expect(revised.bots.at(-1)).toMatchObject({ agent: 'codex', model: '', effort: '' })
})

const draft = '有哪些现成产品，常见做法和费用是什么？请给来源网址。'
const choice = { question: '有哪些公开的价格？请给来源网址。', deep: false }
const chat = '{"type":"chat","chat":"c_abc"}\n'
const done = (code = 0, text = '答复') => JSON.stringify({ type: 'done', code, text }) + '\n'

async function researchFixture(questions = ask.整理问题.questions, research: unknown = draft) {
  const data = await fixture({ 整理问题: { questions }, 起草调研问题: { research } })
  const dir = join(data.home, 'Library/Application Support/gemini-ask')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'helper.sock'), '')
  return data
}

it('没有助手时不改原提示、不留调研字段，零题照常开评', async () => {
  const { c, wait, calls, store, requests } = await fixture({ 整理问题: { questions: [], research: draft } })
  const id = (await c.begin('想法', []))!
  expect(await wait(id, 'ready')).not.toHaveProperty('research')
  expect(await readFile(join(store, id, 'case.json'), 'utf8')).not.toContain('research')
  expect((await calls('整理问题'))[0].task).not.toMatch(/research|调研/)
  expect(requests).toEqual([])
})

it.each([null, 3, ' ', '字'.repeat(1001), '内部代号', 'a@example.com'])('调研草稿不合格也照常整理问题 %#', async bad => {
  const { c, wait, calls, words } = await researchFixture(undefined, bad)
  words.push('内部代号')
  const id = (await c.begin('想法', []))!
  expect(await wait(id, 'asking')).not.toHaveProperty('research')
  expect(await calls('整理问题')).toHaveLength(1)
  expect(await c.meet(id, {})).toBe(true)
  expect(await wait(id, 'ready')).not.toHaveProperty('research')
})

it('有草稿零题也要确认，提醒编号重启不变，跳过不发', async () => {
  const { c, wait, calls, start, requests } = await researchFixture([])
  const ids = []
  for (const idea of ['甲', '乙']) {
    const id = (await c.begin(idea, []))!
    ids.push(id)
    const item = await wait(id, 'confirming')
    expect(item).toMatchObject({ stage: 'confirming', questions: [], research: { state: 'draft', question: draft, deep: false } })
  }
  const task = (await calls('起草调研问题'))[0].task
  for (const word of ['research', '人名', '公司名', '客户', '项目名', '内部数据', '现成产品', '做法', '真实价格', '关键限制', '来源网址']) expect(task).toContain(word)
  const reminders = c.waiting()
  expect(new Set(reminders.map(x => x.id)).size).toBe(2)
  for (const row of reminders) {
    expect(row.id).not.toContain('undefined')
    expect(row.title).toContain('调研')
    expect(row.title).not.toContain('0 个问题')
  }
  await c.shutdown()
  const next = start()
  await next.initialize()
  expect(next.waiting()).toEqual(expect.arrayContaining(reminders))
  expect(await next.lookup(ids[0], null)).toBe(true)
  expect(await next.lookup(ids[1], null)).toBe(true)
  for (const id of ids) expect((await wait(id, 'ready', next)).research?.state).toBe('skipped')
  expect(requests).toEqual([])
})

it('调研只发确认的那一句，敏感或不合格一概不改，报告截短且恢复额度、续评和汇总都能看到', async () => {
  const { c, wait, store, words, requests, sockets, state, calls, start, config } = await researchFixture()
  const file = await c.attach({ name: '内部文件.txt', bytes: Buffer.from('附件内容') })
  if (typeof file === 'string') throw Error(file)
  const id = (await c.begin('内部想法', [file.id]))!, item = await wait(id, 'asking')
  const answers = { [item.questions[0]!.id]: '内部回答' }
  await c.note(id, '起草前的补充')
  expect(await c.meet(id, answers)).toBe(true)
  await wait(id, 'confirming')
  const description = await readFile(join(store, id, 'work/说明.md'), 'utf8')
  for (const word of ['内部想法', '内部文件.txt', '内部回答', '起草前的补充']) expect(description).toContain(word)
  words.push('保密代号')
  const path = join(store, id, 'case.json'), before = await readFile(path, 'utf8')
  for (const bad of [false, {}, { ...choice, deep: 1 }, ...[' ', '字'.repeat(1001), 'a@example.com', '保密代号'].map(question => ({ ...choice, question }))]) {
    expect(await c.lookup(id, bad)).toBe(false)
    expect(await readFile(path, 'utf8')).toBe(before)
  }
  expect(requests).toEqual([])
  expect(await c.lookup(id, choice)).toBe(true)
  expect(await c.note(id, '内部补充')).toBe(true)
  expect(c.working()).toHaveLength(1)
  expect((await c.read())!.busy).toBe(false)
  expect(requests).toEqual([{ action: 'ask', ...choice, level: '高', minutes: 5 }])
  state.quotas = [out]
  sockets[0]!.push('{"type":"note","text":"等"}\n' + chat)
  await until(async () => expect(await readFile(path, 'utf8')).toContain('c_abc'))
  expect(JSON.stringify(await c.read())).not.toContain('c_abc')
  const bytes = Buffer.from(done(0, '资料'.repeat(40000) + '\nhttps://example.org/price'))
  sockets[0]!.push(bytes.subarray(0, 35))
  sockets[0]!.push(bytes.subarray(35))
  const report = (await wait(id, 'waiting')).research!
  expect(report.state).toBe('done')
  expect(report.text!.length).toBeLessThanOrEqual(60000)
  expect(report.text).toMatch(/^资料.*截断.*https:\/\/example.org\/price$/su)
  const work = join(store, id, 'work')
  expect(await readFile(join(work, '调研.md'), 'utf8')).toBe(report.text)
  expect(await steps(join(work, '..'))).toBeUndefined()
  state.quotas = [{ ...out, state: 'low', left: 4 }]
  await config({ 独立评估: '挂起' })
  await c.tick()
  await wait(id, 'meeting')
  expect(await readFile(join(work, '说明.md'), 'utf8')).toContain('调研.md')
  await c.shutdown()
  await config()
  const next = start()
  expect(await next.carryOn(id)).toBe(true)
  expect((await wait(id, 'ready', next)).research).toEqual(report)
  const brief = await readFile(join(work, '说明.md'), 'utf8')
  for (const text of ['调研.md', '内部回答', '内部补充']) expect(brief).toContain(text)
  for (const row of [...await calls('独立评估'), ...await calls('汇总立项书')]) {
    expect(row.task).toContain('外部资料')
    expect(row.task).toContain('网址')
  }
  expect(requests).toHaveLength(1)
})

/** 调研走过的每一步，不带时间。查成了就没有这份。 */
const steps = async (dir: string) => {
  const [name] = (await readdir(dir)).filter(name => /^research-\d+\.txt$/u.test(name))
  return name && (await readFile(join(dir, name), 'utf8')).trim().split('\n').map(line => line.slice(line.indexOf(' ') + 1))
}
it.each([[6, 'permission'], [3, 'busy'], [4, 'helper'], [2, 'other']] as const)('调研返回 %i，写明没查成后开评', async (code, why) => {
  const { c, wait, sockets, store, calls } = await researchFixture()
  const id = (await c.begin('想法', []))!
  await wait(id, 'asking')
  await c.meet(id, {})
  await wait(id, 'confirming')
  expect(await c.lookup(id, choice)).toBe(true)
  sockets[0]!.push(chat + done(code, '助手的原话'))
  const { research } = await wait(id, 'ready')
  expect(research).toMatchObject({ state: 'failed', why })
  expect(await readFile(join(store, id, 'case.json'), 'utf8')).not.toContain('助手的原话')
  await until(async () => expect(await steps(join(store, id))).toEqual(['开始提问', '对话编号：c_abc', `提问，返回 ${code}：助手的原话`]))
  expect(await readFile(join(store, id, 'work/说明.md'), 'utf8')).toContain('这次没查成，以下问题尚未查实：' + choice.question)
  const assessments = await calls('独立评估')
  expect(assessments).toHaveLength(3)
  for (const { task } of assessments) expect(task).toContain('调研问题尚未查实')
})

it('助手中途断开，报错和对话编号留在立项目录', async () => {
  const { c, wait, sockets, store } = await researchFixture()
  const id = (await c.begin('想法', []))!
  await wait(id, 'asking')
  await c.meet(id, {})
  await wait(id, 'confirming')
  await c.lookup(id, choice)
  sockets[0]!.push(chat)
  sockets[0]!.push(null)
  expect((await wait(id, 'ready')).research).toMatchObject({ state: 'failed', why: 'helper' })
  await until(async () => expect(await steps(join(store, id))).toEqual(['开始提问', '对话编号：c_abc', '提问时停下：Error: 助手提前断开']))
})

it('调研记录被换成快捷方式或共用内容的文件，不往里写', async () => {
  const { c, wait, sockets, store } = await researchFixture()
  const id = (await c.begin('想法', []))!
  await wait(id, 'asking')
  await c.meet(id, {})
  await wait(id, 'confirming')
  await c.lookup(id, choice)
  const dir = join(store, id), other = join(store, '别的文件')
  await until(async () => expect(await steps(dir)).toEqual(['开始提问']))
  const name = (await readdir(dir)).find(name => name.startsWith('research-'))!
  await writeFile(other, '原样')
  await rm(join(dir, name))
  await symlink(other, join(dir, name))
  sockets[0]!.push(chat)
  await until(async () => expect(await readFile(join(dir, 'case.json'), 'utf8')).toContain('c_abc'))
  await c['trails'].get(id)!.written
  await rm(join(dir, name))
  await link(other, join(dir, name))
  sockets[0]!.push(done(2, '原话'))
  await wait(id, 'ready')
  await Promise.all(c['researching'])
  expect(await readFile(other, 'utf8')).toBe('原样')
})

it('查成了但立项记录没存好，调研记录留着；存好了才删', async () => {
  for (const broken of [true, false]) {
    const { c, wait, sockets, store } = await researchFixture()
    const id = (await c.begin('想法', []))!
    await wait(id, 'asking')
    await c.meet(id, {})
    await wait(id, 'confirming')
    await c.lookup(id, choice)
    sockets[0]!.push(chat)
    await until(async () => expect(await readFile(join(store, id, 'case.json'), 'utf8')).toContain('c_abc'))
    const save = broken ? vi.spyOn(c as unknown as { save(): Promise<void> }, 'save').mockRejectedValueOnce(new Error('磁盘满了')) : undefined
    sockets[0]!.push(done(0, '报告'))
    await Promise.all(c['researching'])
    if (save) expect(save).toHaveBeenCalled()
    if (broken) expect((await steps(join(store, id)))?.[0]).toBe('开始提问')
    else expect(await steps(join(store, id))).toBeUndefined()
    save?.mockRestore()
  }
})

it.each(['drop', 'carryOn', 'shutdown'] as const)('调研期间 %s 断开，迟到的报告不能写回', async action => {
  const { c, wait, store, sockets, start, requests } = await researchFixture()
  const id = (await c.begin('想法', []))!
  await wait(id, 'asking')
  await c.meet(id, {})
  await wait(id, 'confirming')
  await c.lookup(id, choice)
  if (action === 'shutdown') await c.shutdown()
  else expect(await c[action](id)).toBe(true)
  // 删掉立项时先停笔再删，之后也不再写。
  if (action === 'drop') { await Promise.all(c['researching']); expect(c['trails'].size).toBe(0) }
  // 点「不等了」以后马上退出，也要等记录写完。
  if (action === 'carryOn') { expect(c['researching'].size).toBe(1); await Promise.all(c['researching']) }
  if (action !== 'drop') expect((await steps(join(store, id)))!.map(line => line.split('：')[0])).toEqual(['开始提问', '提问时停下'])
  expect(sockets[0]!.destroyed).toBe(true)
  sockets[0]!.emit('data', Buffer.from(chat + done(0, '迟到')))
  if (action === 'shutdown' || action === 'carryOn') {
    const next = action === 'shutdown' ? start() : c
    expect((await wait(id, 'ready', next)).research).toMatchObject({ state: 'failed', why: action === 'shutdown' ? 'other' : 'stopped' })
    expect(requests).toHaveLength(1)
    expect(await readdir(join(store, id, 'work'))).not.toContain('调研.md')
  } else expect(await readdir(store)).not.toContain(id)
})

it('两项正在评估还可以调研，报告等到名额空出来自动开评', async () => {
  const { c, wait, config, sockets } = await researchFixture()
  const id = (await c.begin('想法', []))!
  await wait(id, 'asking')
  await c.meet(id, {})
  await wait(id, 'confirming')
  await config({ 整理问题: '挂起' })
  const first = await c.begin('甲', []), second = await c.begin('乙', [])
  expect((await c.read())!.busy).toBe(true)
  expect(await c.lookup(id, choice)).toBe(true)
  sockets[0]!.push(done())
  expect((await wait(id, x => x.research?.state === 'done')).stage).toBe('researching')
  expect(c.working()).toHaveLength(3)
  expect(await c.drop(first)).toBe(true)
  await wait(id, 'ready')
  expect(await c.drop(second)).toBe(true)
})

async function timedResearch(deep: boolean) {
  const data = await researchFixture()
  const { c, wait, sockets, requests, state, store } = data
  const id = (await c.begin('想法', []))!
  await wait(id, 'asking')
  await c.meet(id, {})
  await wait(id, 'confirming')
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  clean.push(async () => { vi.useRealTimers() })
  expect(await c.lookup(id, { ...choice, deep })).toBe(true)
  const advance = async (minutes: number) => {
    state.now += minutes * minute
    await vi.advanceTimersByTimeAsync(minutes * minute)
  }
  const reply = async (code: number) => {
    const socket = sockets.at(-1)!
    socket.push((requests.length === 1 ? chat : '') + done(code))
    await until(() => expect(socket.destroyed).toBe(true))
    await until(() => expect(c.count).toBe(1))
  }
  return { ...data, id, advance, reply, path: join(store, id, 'case.json') }
}

it('深度调研的开始回执不是报告，重启仍按原时间在第30和35分钟取', async () => {
  const { c, wait, start, id, advance, reply, requests, sockets } = await timedResearch(true)
  expect(requests).toEqual([{ action: 'ask', question: choice.question, deep: true }])
  await reply(0)
  await advance(25)
  await c.shutdown()
  expect(vi.getTimerCount()).toBe(0)
  const next = start()
  await next.initialize()
  await advance(4)
  expect(requests).toHaveLength(1)
  await advance(1)
  const read = { action: 'read', chat: 'c_abc', minutes: 1 }
  await until(() => expect(requests).toEqual([requests[0], read]))
  sockets[1]!.push(done(5))
  await until(() => expect(sockets[1]!.destroyed).toBe(true))
  await until(() => expect(next.count).toBe(1))
  await advance(4)
  expect(requests).toHaveLength(2)
  await advance(1)
  await until(() => expect(requests).toEqual([requests[0], read, read]))
  // 查过没用的来源有几百条，留着会把正文后面的内容挤掉。
  sockets[2]!.push(done(0, ['正式报告', '', '报告中使用的信息来源', '  甲 - 官网', '  丙', '  丁', '', '已查阅但未使用的信息来源', '  乙', '', '来源网址：', '- 甲- 官网：https://a.example/1', '- 丙： https://c.example/1', '- 乙：https://b.example/' + 'x'.repeat(70000)].join('\n')))
  expect((await wait(id, 'ready', next)).research?.text).toBe('正式报告\n\n报告中使用的信息来源\n\n- 甲- 官网：https://a.example/1\n- 丙： https://c.example/1\n- 丁')
})

it('深度调研满90分钟断开尚未交回的读取', async () => {
  const { c, wait, id, advance, reply, requests, sockets } = await timedResearch(true)
  await reply(0)
  await advance(30)
  await until(() => expect(requests).toHaveLength(2))
  await advance(59)
  expect(sockets[1]!.destroyed).toBe(false)
  await advance(1)
  expect((await wait(id, 'ready')).research?.why).toBe('timeout')
  expect(sockets[1]!.destroyed).toBe(true)
  expect(c.working()).toEqual([])
})

it('普通调研答复未完，隔两分钟再取，重启也总共只取两次', async () => {
  const { c, start, wait, id, advance, reply, requests, sockets } = await timedResearch(false)
  await reply(5)
  await advance(1)
  expect(requests).toHaveLength(1)
  await advance(1)
  await until(() => expect(requests).toHaveLength(2))
  await reply(5)
  await c.shutdown()
  const next = start()
  await next.initialize()
  await advance(1)
  expect(requests).toHaveLength(2)
  await advance(1)
  await until(() => expect(requests).toHaveLength(3))
  sockets[2]!.push(done(5))
  expect((await wait(id, 'ready', next)).research?.why).toBe('timeout')
  expect(requests.slice(1)).toEqual(Array(2).fill({ action: 'read', chat: 'c_abc', minutes: 1 }))
})

it('起草调研问题时额度用完也等，恢复了接着起草，不重新整理问题', async () => {
  const { c, wait, config, state, calls } = await researchFixture([])
  await config({ 起草调研问题: '额度报错' })
  const id = (await c.begin('想法', []))!
  expect((await wait(id, 'waiting')).missing).toEqual(['claude'])
  await config()
  state.quotas = [{ ...out, agent: 'claude', state: 'low', left: 50 }]
  await c.tick()
  await wait(id, item => item.stage !== 'waiting' && item.stage !== 'scoping')
  expect(await calls('起草调研问题')).toHaveLength(2)
  expect(await calls('整理问题')).toHaveLength(1)
})

it('备份取回的旧版记录还停在起草那一步，也等他点继续', async () => {
  const { c, wait, store, home, start, calls } = await fixture({ 独立评估: '挂起' })
  const id = (await c.begin('测试', []))!
  await wait(id, 'meeting')
  await c.shutdown()
  const path = join(store, id, 'case.json'), before = (await calls('独立评估')).length
  const { paused, auto, ...old } = JSON.parse(await readFile(path, 'utf8'))
  expect([paused, auto]).toEqual([true, true])
  await writeFile(path, JSON.stringify({ ...old, stage: 'asking', questions: [], seats: [] }))
  await quietDown(home, home)
  const next = start()
  expect(await wait(id, 'scoping', next)).toMatchObject({ paused: true, trouble: true })
  await next.tick()
  expect(await calls('独立评估')).toHaveLength(before)
  // 列不出目录、读不出那一份，都中止恢复，不当成没有。
  await chmod(store, 0)
  await expect(quietDown(home, home)).rejects.toMatchObject({ code: 'EACCES' })
  await chmod(store, 0o700)
  await rm(path)
  await mkdir(path)
  await expect(quietDown(home, home)).rejects.toMatchObject({ code: 'EISDIR' })
})

it('备份取回的调研停住，手动继续也不连接助手', async () => {
  const { c, wait, start, home, id, reply, requests, advance } = await timedResearch(true)
  await reply(0)
  await c.shutdown()
  await quietDown(home, home)
  const next = start()
  await wait(id, x => x.paused, next)
  await advance(40)
  expect(next.working()).toEqual([])
  expect(next.waiting()).toHaveLength(1)
  expect(await next.carryOn(id)).toBe(true)
  expect((await wait(id, 'ready', next)).research?.why).toBe('stopped')
  expect(requests).toHaveLength(1)
})

it('调研记录损坏只舍弃调研，原立项可以继续', async () => {
  const { c, wait, start, id, path, requests } = await timedResearch(false)
  await c.shutdown()
  const item = JSON.parse(await readFile(path, 'utf8'))
  item.research = { ...item.research, question: 123, chat: 'c_abc' }
  await writeFile(path, JSON.stringify(item))
  expect(validCase(item, id)).toBe(true)
  expect(await wait(id, 'ready', start())).not.toHaveProperty('research')
  expect(requests).toHaveLength(1)
})

it.each(['bad', '{"type":"note"}', '{"type":"chat","chat":"../"}', '{"type":"done","code":"0","text":"错"}',
  '{"type":"done","code":0}', '{"type":"other"}', '超限', '断开'])('助手回了坏数据或提前断开也开评 %s', async bad => {
  const { c, wait, id, sockets } = await timedResearch(false)
  const socket = sockets[0]!
  if (bad === '断开') socket.push(null)
  else if (bad === '超限') {
    const line = JSON.stringify({ type: 'note', text: 'a'.repeat(2 * 1024 * 1024) }) + '\n'
    socket.push(line)
    socket.push(line + done())
  } else socket.push(bad + '\n' + done())
  expect((await wait(id, 'ready')).research?.state).toBe('failed')
  expect(socket.destroyed).toBe(true)
})

it('助手在但没给调研草稿，零题直接评估', async () => {
  const { c, wait, config, requests } = await researchFixture([])
  await config()
  const id = (await c.begin('想法', []))!
  expect(await wait(id, 'ready')).not.toHaveProperty('research')
  expect(requests).toEqual([])
})

it('收到对话编号但没等到开始回执就退出，过期重启不再切换客户端', async () => {
  const { c, id, start, wait, sockets, requests, path, advance } = await timedResearch(true)
  sockets[0]!.push(chat)
  await until(async () => expect(await readFile(path, 'utf8')).toContain('c_abc'))
  await c.shutdown()
  expect(vi.getTimerCount()).toBe(0)
  await advance(90)
  expect((await wait(id, 'ready', start())).research?.why).toBe('timeout')
  expect(requests).toHaveLength(1)
})

it('深度调研读取中重启，隔够五分钟再读，不重发问题', async () => {
  const { c, id, start, wait, sockets, requests, advance, reply } = await timedResearch(true)
  await reply(0)
  await advance(30)
  await until(() => expect(requests).toHaveLength(2))
  await c.shutdown()
  expect(sockets[1]!.destroyed).toBe(true)
  // 退出流程走完时，最后那句报错已经写好了。
  expect((await steps(join(c['options'].store, id)))!.at(-1)).toMatch(/^第 1 次取报告时停下：/u)
  const next = start()
  await next.initialize()
  await advance(4)
  expect(requests).toHaveLength(2)
  await advance(1)
  await until(() => expect(requests).toHaveLength(3))
  expect(requests[2]).toEqual({ action: 'read', minutes: 1, chat: 'c_abc' })
  // 关掉以前走过的几步还在，重开后接着往下记。
  const { store } = c['options']
  await until(async () => expect((await steps(join(store, id)))?.map(line => line.split('：')[0])).toEqual(['开始提问', '对话编号', '提问，返回 0', '第 1 次取报告时停下', '重新打开后接着取，对话编号']))
  sockets[2]!.push(done())
  expect((await wait(id, 'ready', next)).research?.state).toBe('done')
})

it.each(['drop', 'carryOn'] as const)('已经开始深度调研，%s 清掉后续读取', async action => {
  const { c, id, wait, requests, advance, reply } = await timedResearch(true)
  await reply(0)
  expect(await c[action](id)).toBe(true)
  if (action === 'carryOn') expect((await wait(id, 'ready')).research?.why).toBe('stopped')
  expect(vi.getTimerCount()).toBe(0)
  await advance(90)
  expect(requests).toHaveLength(1)
})

it('普通调研助手一直不回也能超时开评', async () => {
  const { wait, id, sockets, advance } = await timedResearch(false)
  await advance(16)
  expect((await wait(id, 'ready')).research?.why).toBe('timeout')
  expect(sockets[0]!.destroyed).toBe(true)
})

it('立项评估、立项书、员工配置沿用同一套八岗，常规开发与核心开发可分别换模型', async () => {
  const { c, id, name, dir, calls, wait } = await building()
  for (const phase of ['独立评估', '汇总立项书']) {
    const rows = await calls(phase)
    expect(rows.length).toBeGreaterThan(0)
    for (const { task } of rows) {
      expect(task).toContain('routine 常规开发 antigravity')
      expect(task).toContain('backend 核心开发 codex')
      expect(task).toContain('review 审查 codex')
      expect(task).toContain('test 测试 codex')
      expect(task).toContain('数据迁移')
    }
  }
  for (const kind of ['routine', 'ui', 'test', 'copy']) expect(await c.setBot(id, kind, 'add')).toBe(true)
  expect(await c.approve(id, name, dirname(dir))).toBe(true)
  await wait(id, 'started')
  const staff = await readFile(join(dir, '员工配置.md'), 'utf8')
  expect(staff.match(/^## /gmu)).toHaveLength(8)
  for (const word of ['codex-worker', 'agy-worker', 'codex-review', 'gemini-ask', 'agy-ask --copy', '只读', '按当天的分工']) expect(staff).toContain(word)
  expect(staff).toMatch(/## 常规开发[^#]+review（Codex）/u)
  expect(staff).toMatch(/## backend[^#]+lead（Claude Code）/u)
  expect(staff).not.toMatch(/alpha|opus|gemini-4/u)
  expect(await c.setProjectBot(id, 'routine', { agent: 'codex', model: 'alpha', effort: 'high' })).toBe('ok')
  expect(await readFile(join(dir, '员工配置.md'), 'utf8')).toMatch(/## 常规开发[^#]+lead（Claude Code）/u)
})

it('起草失败也继续评估', async () => {
  const { c, wait, config, requests } = await researchFixture([])
  await config({ 起草调研问题: '失败' })
  const id = (await c.begin('想法', []))!
  expect(await wait(id, 'ready')).not.toHaveProperty('research')
  expect(requests).toEqual([])
})

it('起草中退出后自己接着做，起草和确认都能补充、搁置和继续', async () => {
  const { c, wait, config, start, requests, calls } = await researchFixture([])
  await config({ 起草调研问题: '挂起' })
  const id = (await c.begin('想法', []))!
  await wait(id, 'scoping')
  expect(await c.note(id, '优先查现成产品')).toBe(true)
  expect(await c.shelve(id)).toBe(true)
  expect(await c.carryOn(id)).toBe(true)
  await c.shutdown()
  await config({ 起草调研问题: { research: draft } })
  const next = start()
  await wait(id, 'confirming', next)
  expect((await next.read())?.waiting).toEqual([id])
  expect(await next.note(id, '补充一点')).toBe(true)
  expect(await next.shelve(id)).toBe(true)
  expect(next.waiting()).toHaveLength(0)
  await next.shutdown()
  const restored = start()
  expect(await restored.carryOn(id)).toBe(true)
  expect((await wait(id, 'confirming', restored)).notes).toHaveLength(2)
  expect(await restored.lookup(id, null)).toBe(true)
  await wait(id, 'ready', restored)
  expect(await calls('整理问题')).toHaveLength(1)
  expect(requests).toEqual([])
})

it('多份待处理立项都带上开始等待时间，按等得最久的排前', async () => {
  const { c, wait, state } = await fixture()
  const firstAt = state.now
  const first = (await c.begin('先开始', []))!
  await wait(first, 'ready')
  state.now += 60_000
  const secondAt = state.now
  const second = (await c.begin('后开始', []))!
  await wait(second, 'ready')
  const list = c.waiting()
  expect(list.map(item => [item.key, item.at])).toEqual([
    ['committee:' + first, firstAt],
    ['committee:' + second, secondAt],
  ])
})

const trial = { tool: '网站自带的翻译加通知', steps: ['打开通知'], look: ['是否一分钟内收到'], enough: '三天都及时收到', days: 3, cost: 0 }
it('先试现成的办法：到期才提醒，再试两天就收回，重开还在；不够用回到立项书，文档写明试过', async () => {
  const day = 86_400_000, { c, config, state, wait, start, name, dir, id } = await building()
  expect(await c.tryFirst(id, 'start')).toBe(false)
  await config({ 修改立项书: { ...book, changes: ['加上现成的办法'], trial } })
  expect(await c.revise(id, '看看有没有现成的')).toBe(true)
  const offered = await wait(id, item => item.stage === 'ready' && item.proposal?.trial)
  const dispute = offered.proposal!.disputes[0]!
  expect(await c.pick(id, dispute.id, dispute.options[0]!.id)).toBe(true)
  const began = state.now
  expect(await c.tryFirst(id, 'start')).toBe(true)
  expect(await c.tryFirst(id, 'start')).toBe(false)
  expect(await c.approve(id, name, dirname(dir), 'auto')).toBe(false)
  expect(c.waiting()).toEqual([])
  state.now = began + 3 * day
  expect(c.waiting()).toEqual([expect.objectContaining({ at: began + 3 * day, title: expect.stringContaining('试用到期') })])
  expect([await c.tryFirst(id, 'more'), await c.tryFirst(id, 'more')]).toEqual([true, false])
  expect(c.waiting()).toEqual([])
  await c.shutdown()
  const next = start()
  expect((await wait(id, 'shelved', next)).trying).toEqual({ at: began, until: began + 5 * day })
  expect(await next.tryFirst(id, 'enough')).toBe(true)
  state.now = began + 9 * day
  expect(next.waiting()).toEqual([])
  expect(await next.tryFirst(id, 'short')).toBe(true)
  expect(await next.tryFirst(id, 'start')).toBe(false)
  expect(await next.approve(id, name, dirname(dir), '随便')).toBe(false)
  expect(await next.approve(id, name, dirname(dir), 'local')).toBe(true)
  await wait(id, 'started', next)
  const [product, rules] = await Promise.all(['产品说明.md', 'AGENTS.md'].map(file => readFile(join(dir, file), 'utf8')))
  expect(product).toContain(trial.tool)
  expect(product).toContain('起试过，还是决定立项')
  expect(rules).toContain('用户说「发布」，才公开发布')
  expect(rules).toContain('花钱、删数据、对外发消息、修改权限或密钥前')
})

it.each([false, true])('手改过 AGENTS.md，重新批准时一字不动、不改权限，开场白请 Claude 换上线办法（换成链接：%s）', async linked => {
  const { c, id, name, dir, wait } = await building(), file = join(dir, 'AGENTS.md')
  expect(await c.approve(id, name, dirname(dir), 'auto')).toBe(true)
  await wait(id, 'started')
  const mine = await readFile(file, 'utf8') + '\n上线：先备份，禁止清空旧库。  \n\n'
  if (linked) { await writeFile(join(dir, '规矩.md'), mine); await rm(file); await symlink('规矩.md', file) }
  else { await writeFile(file, mine); await chmod(file, 0o600) }
  expect(await c.back(id)).toBe(true)
  expect(await c.approve(id, name, dirname(dir), 'ask')).toBe(true)
  const built = await wait(id, 'started')
  expect(await readFile(file, 'utf8')).toBe(mine)
  if (!linked) expect((await stat(file)).mode & 0o777).toBe(0o600)
  expect(built.approved!.kept).toEqual(['AGENTS.md'])
  expect(openingText(built.approved!)).toContain(releaseLine('ask'))
  expect(openingText({ ...built.approved!, kept: undefined })).not.toContain('上线')
})

it('搁置的能删：立项记录没了，建好的项目文件夹原样留着；没搁置的删不掉', async () => {
  const { c, id, name, dir, path, wait } = await building()
  expect([await c.drop(id), await c.drop(id, true)]).toEqual([false, false])
  expect(await c.approve(id, name, dirname(dir), 'ask')).toBe(true)
  await wait(id, 'started')
  expect(await c.back(id)).toBe(true)
  if ((await c.read())!.cases[0]!.stage !== 'shelved') expect(await c.shelve(id)).toBe(true)
  const files = await readdir(dir)
  // 点「取消立项」以后才搁置的，不按删除算。
  expect(await c.drop(id)).toBe(false)
  expect(await c.drop(id, true)).toBe(true)
  expect((await c.read())!.cases).toEqual([])
  await expect(stat(dirname(path))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readdir(dir)).toEqual(files)
})

it('项目不建到立项记录目录里；以前建进去的，那份立项删不掉', async () => {
  const { c, id, state, store } = await building()
  state.folders = [join(store, id, 'work'), join(store, id, 'work')]
  expect((await c.read())!.home).not.toContain(store)
  expect(await c.shelve(id)).toBe(true)
  await mkdir(join(store, id, '记账本', '.git'), { recursive: true })
  await writeFile(join(store, id, '记账本', '.git', 'monitor-case'), id)
  expect(await c.drop(id, true)).toBe(false)
  expect(await readdir(join(store, id))).toContain('记账本')
})

it('删立项前查深层 .git（目录或文件）、任意立项已批准或退回目录及不可读子目录，普通立项仍可删', async () => {
  // 1. 普通搁置立项照常可删；深层子目录存在无 monitor-case 标记的 .git 目录 → 不删。
  {
    const { c, id, store } = await building()
    expect(await c.shelve(id)).toBe(true)
    await mkdir(join(store, id, 'work', '某项目', '.git'), { recursive: true })
    expect(await c.drop(id, true)).toBe(false)
    expect(await readdir(join(store, id, 'work'))).toContain('某项目')
    await rm(join(store, id, 'work', '某项目'), { recursive: true, force: true })
    expect(await c.drop(id, true)).toBe(true)
  }
  // 2. 深层子目录存在 .git 文件（如 worktree）→ 不删。
  {
    const { c, id, store } = await building()
    expect(await c.shelve(id)).toBe(true)
    await mkdir(join(store, id, 'work', '子副本'), { recursive: true })
    await writeFile(join(store, id, 'work', '子副本', '.git'), 'gitdir: /somewhere/else\n')
    expect(await c.drop(id, true)).toBe(false)
    expect(await readdir(join(store, id, 'work'))).toContain('子副本')
  }
  // 3. 子目录不可读（目录读不全）→ 不删。
  {
    const { c, id, store } = await building()
    expect(await c.shelve(id)).toBe(true)
    const locked = join(store, id, 'work', '无权限')
    await mkdir(locked, { recursive: true })
    await chmod(locked, 0o000)
    try {
      expect(await c.drop(id, true)).toBe(false)
      expect(await readdir(join(store, id, 'work'))).toContain('无权限')
    } finally {
      await chmod(locked, 0o700)
    }
  }
  // 4. 任何立项的 approved.dir 或 returnedDirs 落在该目录内（即使还没有 .git）→ 不删。
  for (const field of ['approved', 'returnedDirs'] as const) {
    const { c, id: targetId, store, start, wait } = await building()
    const otherId = (await c.begin('另一份立项', []))!
    await wait(otherId, 'ready')
    expect(await c.shelve(targetId)).toBe(true)
    const insideDir = join(store, targetId, 'work', '项目文件夹')
    await mkdir(insideDir, { recursive: true })
    await c.shutdown()
    const otherFile = join(store, otherId, 'case.json')
    const saved = JSON.parse(await readFile(otherFile, 'utf8'))
    if (field === 'approved') saved.approved = { name: '项目文件夹', dir: insideDir, at: Date.now(), release: 'ask' }
    else saved.returnedDirs = [insideDir]
    await writeFile(otherFile, JSON.stringify(saved))
    const next = start()
    expect(await next.drop(targetId, true), field).toBe(false)
    expect(await readdir(join(store, targetId, 'work'))).toContain('项目文件夹')
    await next.shutdown()
  }
})

it('项目文件夹被删掉以后：页面读得到，能用原名重新批准、新建一个，上线办法还记得', async () => {
  const { c, id, name, dir, wait, start, findSession, state } = await building()
  expect(await c.approve(id, name, dirname(dir), 'local')).toBe(true)
  await wait(id, 'started')
  expect((await c.read())!.cases[0]!.folderGone).toBeUndefined()
  expect(c.waiting()).toHaveLength(1)
  await rm(dir, { recursive: true })
  // 没打开页面，光是提醒前看一眼也不再催他交给 Claude。
  await c.look()
  expect(c.waiting()).toEqual([])
  expect((await c.read())!.cases[0]!.folderGone).toBe(true)
  expect(await c.back(id)).toBe(true)
  await c.shutdown()
  const next = start(), item = (await next.read())!.cases[0]!
  expect([item.release, item.folderGone]).toEqual(['local', true])
  expect(await next.checkName(name, id)).toBe('ok')
  expect(await next.approve(id, name, dirname(dir), 'local')).toBe(true)
  await wait(id, 'started', next)
  expect(await readdir(dir)).toContain('产品说明.md')
  const built = (await next.read())!.cases[0]!
  expect([built.folderGone, built.approved!.handoff]).toEqual([undefined, undefined])
  expect(next.waiting()).toHaveLength(1)
  // 同一个位置以前的 Claude 会话是旧项目的，不接。
  expect(await next.handoff(id)).toBe('opened')
  expect(findSession).toHaveBeenLastCalledWith(dir, true, state.now)
  await next.shutdown()
})
