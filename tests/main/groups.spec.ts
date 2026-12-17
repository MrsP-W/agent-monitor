import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Groups, parseSpeech, plainReport, rulesWith } from '../../src/main/groups.ts'
import type { DispatchProjectSource, DispatchRun, GroupMessage } from '../../src/shared/dispatch.ts'

/** 整套测试一起跑时起进程会慢，多等一会儿。 */
const until = (check: () => unknown) => vi.waitFor(check, 8000)
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

it('按标签拆成群消息：分工拆出谁做什么，拍板拆出选项，标签前面的话不发', () => {
  expect(parseSpeech('先看看代码。\n\n【分工】慢在哪还不清楚，先查再改。\n- Antigravity：先查慢在哪\n- **Codex**: 把慢的改掉\n- Claude Code：做界面\n')).toEqual([
    { kind: 'plan', text: '慢在哪还不清楚，先查再改。', tasks: [{ from: 'antigravity', text: '先查慢在哪' }, { from: 'codex', text: '把慢的改掉' }, { from: 'claude', text: '做界面' }] }])
  expect(parseSpeech('【汇报】界面做完了。\n【等你拍板】要不要只显示 30 天？\n- 只显示快一些\n\n我建议 30 天。\n- 只显示 30 天\n- **全部显示**')).toEqual([
    { kind: 'report', text: '界面做完了。' }, { kind: 'ask', text: '要不要只显示 30 天？\n- 只显示快一些\n\n我建议 30 天。', options: ['只显示 30 天', '全部显示'] }])
  expect(parseSpeech('**【总结】**：全做完了。')).toEqual([{ kind: 'summary', text: '全做完了。' }])
  expect(parseSpeech('等 Codex 交回，再发【总结】。')).toEqual([])
  expect(parseSpeech('【总结】')).toEqual([])
})

it('汇报取写给总指挥的那几句，没写的取第一段正文', () => {
  expect(plainReport('给总指挥：慢在两处，\n都查清了。\n\n## 依据\nsrc/a.ts')).toBe('慢在两处，\n都查清了。')
  expect(plainReport('# 结论\n\n**查完了**，没问题。\n\n细节')).toBe('查完了，没问题。')
  expect(plainReport('')).toBe('')
  expect(plainReport('长'.repeat(500))).toHaveLength(401)
})

const follow = { model: 'default', effort: 'default' }
const chosen = { lead: follow, ui: { model: 'fable', effort: 'default' } }
afterEach(() => { chosen.lead = follow })

/** 假的 Claude 命令行：按收到的话回一段事先写好的事件。 */
const cli = `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\\n')
const out = row => process.stdout.write(JSON.stringify(row) + '\\n')
const say = text => out({ type: 'assistant', message: { role: 'assistant', model: 'x', content: [{ type: 'text', text }] } })
const done = () => out({ type: 'result', subtype: 'success', is_error: false })
let buffer = ''
process.stdin.on('data', chunk => { buffer += chunk; let i; while ((i = buffer.indexOf('\\n')) >= 0) { const text = JSON.parse(buffer.slice(0, i)).message.content[0].text; buffer = buffer.slice(i + 1)
  out({ type: 'system', subtype: 'init' })
  if (text === '开工') { out({ type: 'assistant', message: { role: 'assistant', model: 'x', content: [{ type: 'tool_use', name: 'Bash', input: { description: '派给 Codex' } }] } })
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{}] }); say('【分工】先改。\\n- Codex：改快点'); say('已派出，等它交回。'); done() }
  else if (text === '交回') { out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }); say('【总结】全做完了。'); done() }
  else if (text === '两个问题') { say('【等你拍板】清空测试库吗？\\n- 同意'); say('【等你拍板】清空生产库吗？\\n- 同意'); done() }
  else if (text === '问我') { say('【等你拍板】用哪个？\\n- 甲\\n- 乙'); done() }
  else if (text === '额度') out({ type: 'result', subtype: 'success', is_error: true, result: 'You have hit your limit' })
  else if (text === '崩了') process.exit(3)
  else if (text === '一直干') {}
  else { out({ type: 'assistant', parent_tool_use_id: 'sub', message: { role: 'assistant', model: 'x', content: [{ type: 'text', text: '【汇报】子代理的话' }] } }); say('答：' + text); done() } } })
process.stdin.on('end', () => process.exit(0))
`

async function setup(projects?: DispatchProjectSource[]) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'groups-')))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'shop'), bin = join(home, 'claude'), log = join(home, 'calls.jsonl'), store = join(home, 'store')
  await mkdir(dir)
  await writeFile(bin, cli)
  await chmod(bin, 0o755)
  const runs: DispatchRun[] = [], disabled: string[] = [], notify = vi.fn<(key: string, name: string, message: GroupMessage) => void>(), stop = vi.fn(async (id: string) => { runs.find(run => run.id === id)!.state = 'stopped'; return 'stopped' as const })
  const available = vi.fn(async () => ({ state: { agent: 'claude' as const, available: true } as { agent: 'claude'; available: boolean; problem?: 'signed-out' }, binary: { path: bin, revision: '', directories: [] }, env: { PATH: process.env.PATH, FAKE_LOG: log } as NodeJS.ProcessEnv }))
  const source = projects ?? [{ key: 'cg-1', name: '网店', chats: [{ dir, hidden: false }] }]
  const pick = { dir }
  const open = (now = Date.now) => {
    const groups = new Groups({ now, store, home, idleMs: 60, lostMs: 200, notify, disabled: () => disabled, roles: async () => chosen, configurable: async () => true, projects: { read: async () => source }, cli: { available, root: async () => join(home, '.claude') },
      dispatch: { state: async () => ({ at: 0, runs }), stop, pickFolder: async () => pick.dir, detail: async id => ({ run: runs.find(run => run.id === id)!, task: '', report: '给总指挥：改快了一半。\n\n细节' }) } })
    cleanups.push(() => groups.shutdown())
    return groups
  }
  const said = async (groups: Groups, key = 'cg-1') => (await groups.chat(key))!.messages.map(message => [message.from, message.kind, message.text])
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { args: string[]; cwd: string })
  const session = async () => JSON.parse(await readFile(join(store, 'groups.json'), 'utf8'))['cg-1'].session as string
  return { home, dir, pick, source, runs, disabled, notify, stop, available, open, said, calls, session }
}
const run = (id: string, session: string, more: Partial<DispatchRun> = {}): DispatchRun => ({ id, agent: 'codex', role: 'write', model: '', title: '改查询', dir: '', session, state: 'running', startedAt: Date.now(), lastAt: Date.now(), steps: [], files: 0, ...more })

it('说一句就开工：分工发到群里，Codex 做完用自己的名字汇报，最后收尾；自言自语不发', async () => {
  const at = await setup(), groups = at.open()
  expect(await groups.say('cg-1', ' 开工 ')).toBe('ok')
  await until(async () => expect(await at.said(groups)).toEqual([['me', 'say', '开工'], ['claude', 'plan', '先改。']]))
  const [call] = await at.calls(), session = await at.session()
  expect(call!.cwd).toBe(at.dir)
  // 权限跟总指挥自己的 Claude 设置走，监控台不替他放开。
  expect(call!.args.join(' ')).not.toMatch(/--permission-mode|dangerously/u)
  expect(call!.args).toEqual(expect.arrayContaining(['--permission-prompts', 'none', '--session-id', session, '--append-system-prompt', rulesWith(chosen.ui)]))
  at.runs.push(run('codex-worker/1', session), run('codex-worker/别人的', 'other'))
  await until(async () => {
    const chat = (await groups.chat('cg-1'))!
    expect([chat.runs.map(item => item.id), chat.claude]).toEqual([['codex-worker/1'], undefined])
  })
  expect((await groups.groups())!.groups[0]).toMatchObject({ busy: true, waiting: false })
  Object.assign(at.runs[0]!, { state: 'done', endedAt: Date.now() })
  // 后台那件活结束的通知里带着交回，Claude 接着收尾；汇报排在收尾前面。
  expect(await groups.say('cg-1', '交回')).toBe('ok')
  await until(async () => expect((await at.said(groups)).slice(2).filter(item => item[0] !== 'me')).toEqual([['codex', 'report', '改快了一半。'], ['claude', 'summary', '全做完了。']]))
  expect(at.notify.mock.calls.map(([key, name, message]) => [key, name, message.kind])).toEqual([['cg-1', '网店', 'summary']])
  // 没活了就收掉进程；再说话接着同一段对话。
  await until(() => expect(groups.count).toBe(0))
  await mkdir(join(at.home, '.claude/projects/p'), { recursive: true })
  await writeFile(join(at.home, '.claude/projects/p', session + '.jsonl'), '')
  await new Promise(resolve => setTimeout(resolve, 300))
  expect(await groups.say('cg-1', '再来')).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'say', '答：再来']))
  expect((await at.calls()).at(-1)!.args.slice(-2)).toEqual(['--resume', session])
})

it('等你拍板时标出来，回了就消失；重新打开应用记录还在，接不上的对话另起一段', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  await until(async () => expect((await groups.groups())!.groups[0]).toMatchObject({ waiting: true, last: { kind: 'ask', text: '用哪个？', options: ['甲', '乙'] } }))
  const first = await at.session()
  await groups.shutdown()
  const again = at.open()
  expect((await at.said(again)).map(item => item[1])).toEqual(['say', 'ask'])
  await again.say('cg-1', '甲')
  expect((await again.groups())!.groups[0]!.waiting).toBe(false)
  expect(await at.session()).not.toBe(first)
})

it('额度用完、中途断掉都说清楚；连着说的两句只开一个进程', async () => {
  const at = await setup(), groups = at.open()
  await Promise.all([groups.say('cg-1', '一'), groups.say('cg-1', '额度')])
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toContain('额度用完了'))
  expect(await at.calls()).toHaveLength(1)
  await groups.say('cg-1', '崩了')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 出错停下了，已经改的文件留着。再说一句就接着干。']))
})

it('都停下：先停派出去的活，再停 Claude，只说一次；没登录、文件夹不在、空话都不开工', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  at.runs.push(run('codex-worker/1', await at.session()))
  await until(async () => expect((await groups.chat('cg-1'))!.claude).toBeTruthy())
  expect(await groups.halt('cg-1')).toBe(true)
  expect(at.stop).toHaveBeenCalledWith('codex-worker/1')
  expect((await at.said(groups)).slice(1)).toEqual([['codex', 'stopped', '「改查询」已停下，已经改的文件留着。'], ['claude', 'stopped', '都停下了，已经改的文件留着。再说一句就接着干。']])
  expect(groups.count).toBe(0)
  expect(await groups.say('cg-1', '  ')).toBe('failed')
  expect(await groups.say('没有的群', '在吗')).toBe('failed')
  at.available.mockResolvedValueOnce({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
  expect(await groups.say('cg-1', '在吗')).toBe('signed-out')
  await rm(at.dir, { recursive: true })
  expect(await groups.say('cg-1', '在吗')).toBe('folder-missing')
  expect((await at.said(groups)).filter(item => item[2] === '在吗')).toEqual([])
  at.disabled.push('claude')
  expect(await groups.groups()).toBeNull()
})

it('群照左栏列，有几个文件夹时用对话最多的；加的文件夹排在后面，已经有的不重复加', async () => {
  const chat = (dir: string, hidden = false) => ({ dir, hidden })
  const at = await setup([{ key: 'cg-1', name: '甲', chats: [chat('/a'), chat('/b'), chat('/b')] }, { key: 'dir:/c', name: 'c', chats: [chat('/c', true)] }, { key: 'cg-2', name: '空', chats: [] }])
  const groups = at.open(), key = await groups.addFolder()
  expect(await groups.addFolder()).toBe(key)
  expect((await groups.groups())!.groups.map(group => [group.name, group.dir])).toEqual([['甲', '/b'], ['shop', at.dir]])
})

it('点哪题的选项就回哪题，说清是哪一题；已经回过的再点不发', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '两个问题')
  await until(async () => expect((await at.said(groups)).filter(item => item[1] === 'ask')).toHaveLength(2))
  const [first, second] = (await groups.chat('cg-1'))!.messages.filter(message => message.kind === 'ask')
  expect(await groups.say('cg-1', '同意', first!.id)).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：你问的这一条：\n清空测试库吗？\n\n我选：同意'))
  expect((await at.said(groups)).filter(item => item[0] === 'me').at(-1)![2]).toBe('同意')
  expect((await groups.groups())!.groups[0]!.waiting).toBe(true)
  expect(await groups.say('cg-1', '同意', first!.id)).toBe('failed')
  expect(await groups.say('cg-1', '同意', second!.id)).toBe('ok')
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)
})

it('进程刚没、退出记录还没写好时先等一等：写好了按做完报，一直没有才报出错', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  const session = await at.session()
  at.runs.push(run('codex-worker/1', session, { state: 'lost' }), run('codex-worker/2', session, { state: 'lost', title: '真断了' }))
  await groups.groups()
  expect((await at.said(groups)).filter(item => item[0] === 'codex')).toEqual([])
  Object.assign(at.runs[0]!, { state: 'done', endedAt: Date.now() })
  await until(async () => expect((await at.said(groups)).filter(item => item[0] === 'codex').map(item => item[1]).sort()).toEqual(['failed', 'report']))
  // 报过出错，后来才读到做完的，补一条汇报，只补一次。
  Object.assign(at.runs[1]!, { state: 'done', endedAt: Date.now() })
  await until(async () => expect((await at.said(groups)).filter(item => item[0] === 'codex').map(item => item[1]).sort()).toEqual(['failed', 'report', 'report']))
  await new Promise(resolve => setTimeout(resolve, 1600))
  await groups.groups()
  expect((await at.said(groups)).filter(item => item[0] === 'codex')).toHaveLength(3)
})

it('有一件没停下来就照实说，不说都停下了', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  at.runs.push(run('codex-worker/1', await at.session()))
  at.stop.mockResolvedValueOnce('failed' as never)
  expect(await groups.halt('cg-1')).toBe(false)
  expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', '「改查询」没停下来，还在干，其他的都停下了。再点一次「都停下」。'])
  expect(groups.count).toBe(1)
})

it('话没送进去就说没发出去，群里不留这一句', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  await until(async () => expect((await at.said(groups)).at(-1)![1]).toBe('ask'))
  const live = (groups as unknown as { live: Map<string, { child: { stdin: { destroy(): void } } }> }).live.get('cg-1')!
  live.child.stdin.destroy()
  expect(await groups.say('cg-1', '甲')).toBe('failed')
  expect((await at.said(groups)).some(item => item[2] === '甲')).toBe(false)
})

it('文件夹不会变来变去：按文件夹成的群只在那个文件夹开工，派生对话再多也不换；页面写着哪个就是哪个；选工作树就在工作树里开工', async () => {
  const chat = (dir: string) => ({ dir, hidden: false })
  const source = [{ key: 'dir:/work/shop', name: 'shop', chats: [chat('/work/other'), chat('/work/other'), chat('/work/shop')] }, { key: 'cg-1', name: '甲', chats: [chat('/a'), chat('/b')] }]
  const at = await setup(source), groups = at.open()
  const dirs = async () => (await groups.groups())!.groups.map(group => group.dir)
  expect(await dirs()).toEqual(['/work/shop', '/a'])
  source[1]!.chats.unshift(chat('/b'), chat('/b'))
  expect(await dirs()).toEqual(['/work/shop', '/a'])
  const tree = join(at.home, 'shop/.trees/one')
  await mkdir(tree, { recursive: true })
  at.pick.dir = tree
  expect(await groups.addFolder()).toBe('dir:' + tree)
  expect((await dirs()).at(-1)).toBe(tree)
})

it('几个群同时开工，存下来的一份都不少；从左栏消失又加回来的群接着原来的对话', async () => {
  const at = await setup(), keys = ['cg-1', 'cg-2', 'cg-3', 'dir:' + at.dir]
  at.source.splice(0, at.source.length, ...keys.map(key => ({ key, name: key, chats: [{ dir: at.dir, hidden: false }] })))
  const groups = at.open()
  expect(await Promise.all(keys.map(key => groups.say(key, '在吗')))).toEqual(['ok', 'ok', 'ok', 'ok'])
  const saved = async () => JSON.parse(await readFile(join(at.home, 'store/groups.json'), 'utf8')) as Record<string, { session: string }>
  expect(Object.keys(await saved()).sort()).toEqual([...keys].sort())
  const key = keys[3]!, before = (await saved())[key]!.session
  at.source.pop()
  expect(await groups.addFolder()).toBe(key)
  expect((await saved())[key]).toMatchObject({ session: before, added: 'shop' })
})

it('话已经送到、记录却没存上时照样算发出去了，不让总指挥再发一遍', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  await until(async () => expect((await at.said(groups)).at(-1)![1]).toBe('ask'))
  await chmod(join(at.home, 'store', (await readdir(join(at.home, 'store'))).find(name => name.endsWith('.jsonl'))!), 0o400)
  expect(await groups.say('cg-1', '甲')).toBe('ok')
  expect((await at.said(groups)).filter(item => item[2] === '甲')).toHaveLength(1)
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)
})

it('话刚说出去、进程还没开起来时也算在干活，退出前会先问', async () => {
  const at = await setup(), groups = at.open(), ready = await at.available(), gate = Promise.withResolvers<typeof ready>()
  at.available.mockReturnValueOnce(gate.promise)
  const saying = groups.say('cg-1', '问我')
  expect(groups.count).toBe(1)
  gate.resolve(ready)
  expect(await saying).toBe('ok')
  await until(() => expect(groups.count).toBe(0))
})

it('点了通知后，左栏隔 15 秒来取也还带着要切到的群，过一阵就不再带', async () => {
  const at = await setup()
  let now = 1_000_000
  const groups = at.open(() => now)
  groups.focus('cg-1')
  now += 15_000
  expect((await groups.groups())!.focus).toEqual({ key: 'cg-1', at: 1_000_000 })
  now += 60_000
  expect((await groups.groups())!.focus).toBeUndefined()
})

it('分工页给「分工和收尾」「做界面」选的模型，下一次开工就用上；跟着设置走时什么都不加', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  await until(() => expect(groups.count).toBe(0))
  expect((await at.calls())[0]!.args).not.toContain('--model')
  chosen.lead = { model: 'opus', effort: 'high' }
  expect(await groups.say('cg-1', '问我')).toBe('ok')
  await until(async () => expect((await at.calls()).length).toBe(2))
  expect((await at.calls())[1]!.args.join(' ')).toContain('--model opus --effort high')
  expect((await groups.groups())!.roles).toBe(true)
  expect(rulesWith({ model: 'sonnet', effort: 'max' })).toContain('model 填 sonnet，effort 填 max')
  expect(rulesWith({ model: 'default', effort: 'low' })).toContain('（Agent 工具的 effort 填 low）')
  expect(rulesWith(follow)).not.toContain('Agent 工具的')
})
