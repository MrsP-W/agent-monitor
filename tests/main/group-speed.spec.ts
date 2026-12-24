import { createHash } from 'node:crypto'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { appendFile, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { AgentQuota } from '../../src/shared/dispatch.ts'
import type { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import { plainLine, toolLine } from '../../src/main/doing.ts'
import { command } from '../command.ts'
import { chosen, cleanups, setup, until } from './groups-fixture.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

const MINUTE = 60_000
const quota = (agent: AgentQuota['agent'], state: AgentQuota['state'], resetsAt = Date.now() + 3 * 86_400_000): AgentQuota => ({ agent, state, window: 'week', left: state === 'out' ? 0 : 4, resetsAt })
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

it('额度一直读不出来，群清单和【分工】也马上出来；读到后只提醒一次，退出后不再写', async () => {
  const at = await setup()
  let now = Date.now()
  const groups = at.open(() => now), reading = Promise.withResolvers<AgentQuota[]>()
  await groups.say('cg-1', '第一句')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句'))
  at.quotas.mockReturnValue(reading.promise)
  // 派出去的活在跑，每次检查都要看额度。
  const session = await at.session()
  at.runs.push({ id: 'codex-worker/1', agent: 'codex', role: 'read', session, state: 'running', dir: at.dir, startedAt: now, lastAt: now, model: '', steps: [], files: 0, title: '查' })
  now += MINUTE + 2_000
  const before = at.quotas.mock.calls.length
  for (let i = 0; i < 3; i++) {
    now += 2_000
    expect(await Promise.race([groups.groups(), sleep(2_000)]), '群清单不等额度').toBeTruthy()
  }
  now += MINUTE
  await groups.groups()
  expect(at.quotas.mock.calls.length - before, '上一次没读完就不再读').toBe(1)
  await groups.say('cg-1', '开工')
  await until(async () => expect((await at.said(groups)).some(([, kind]) => kind === 'plan')).toBe(true))
  const alerts = async () => (await groups.chat('cg-1'))!.messages.filter(m => m.quota)
  expect(await alerts()).toEqual([])
  reading.resolve([quota('codex', 'low')])
  await until(async () => expect(await alerts()).toHaveLength(1))
  now += 2_000
  await groups.groups()
  now += 2_000
  expect(await alerts()).toHaveLength(1)

  const late = Promise.withResolvers<AgentQuota[]>()
  at.quotas.mockReturnValue(late.promise)
  const asked = at.quotas.mock.calls.length
  now += MINUTE + 2_000
  await groups.groups()
  await until(() => expect(at.quotas.mock.calls.length).toBeGreaterThan(asked))
  await groups.shutdown()
  late.resolve([quota('antigravity', 'out')])
  await sleep(50)
  expect(await alerts()).toHaveLength(1)
})

it('没点名的话不等额度：先开 Claude，用五分钟内的上一份；太旧或从来没读到就等', async () => {
  const at = await setup()
  let now = Date.now()
  const groups = at.open(() => now)
  const first = Promise.withResolvers<AgentQuota[]>()
  at.quotas.mockReturnValueOnce(first.promise)
  const opening = groups.say('cg-1', '第一句')
  await until(async () => expect(await at.calls()).toHaveLength(1))
  await sleep(200)
  await expect(at.texts(), '一次都没读到过，等').rejects.toThrow()
  first.resolve([quota('codex', 'low', now + 2 * MINUTE), quota('antigravity', 'low')])
  expect(await opening).toBe('ok')
  await until(async () => expect((await at.texts())[0]).toMatch(/^（额度：Codex.*；Antigravity.*）\n第一句$/u))

  const stuck = Promise.withResolvers<AgentQuota[]>()
  at.quotas.mockReturnValue(stuck.promise)
  now += 3 * MINUTE
  expect(await groups.say('cg-1', '第二句')).toBe('ok')
  // 恢复时间已经过了的那家不再说它快用完。
  await until(async () => expect((await at.texts())[1]).toMatch(/^（额度：Antigravity[^；]*）\n第二句$/u))

  now += 3 * MINUTE
  let sent = false
  const third = groups.say('cg-1', '第三句').then(state => { sent = true; return state })
  await sleep(300)
  expect(sent, '上一份超过五分钟，等').toBe(false)
  stuck.resolve([])
  expect(await third).toBe('ok')
  await until(async () => expect((await at.texts())[2]).toBe('第三句'))
})

it('等额度时快要歇够时间的 Claude 不会被关掉，话照常送到同一个进程', async () => {
  const at = await setup(), groups = at.open(Date.now, undefined, undefined, 1500)
  const stuck = Promise.withResolvers<AgentQuota[]>()
  await groups.say('cg-1', '第一句')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句'))
  Reflect.get(groups, 'quota')['last'] = undefined
  at.quotas.mockReturnValue(stuck.promise)
  const saying = groups.say('cg-1', '第二句')
  await sleep(2000)
  stuck.resolve([])
  expect(await saying).toBe('ok')
  expect(await at.calls()).toHaveLength(1)
})

it('没点名的话在等额度时点了停：开好的 Claude 一起收掉，话不送出去', async () => {
  const at = await setup(), groups = at.open(), reading = Promise.withResolvers<AgentQuota[]>()
  at.quotas.mockReturnValueOnce(reading.promise)
  const saying = groups.say('cg-1', '一直干')
  await until(async () => expect(await at.calls()).toHaveLength(1))
  expect(await groups.halt('cg-1')).toBe(true)
  reading.resolve([])
  expect(await saying).toBe('failed')
  await expect(at.texts()).rejects.toThrow()
  expect(groups.count).toBe(0)
  const { pid } = (await at.calls())[0]!
  expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u)
})

it('点名派给别家的，额度没读到就不派，也不拿上一份顶替', async () => {
  const at = await setup(), groups = at.open(), stuck = Promise.withResolvers<AgentQuota[]>()
  await mkdir(join(at.home, 'bin'))
  command(join(at.home, 'bin', 'codex-worker'), `#!/usr/bin/env node
require('node:fs').writeFileSync('派活', '')
setTimeout(() => {}, 15000)`)
  const sent = () => readFile(join(at.dir, '派活'), 'utf8').then(() => true, () => false)
  await groups.say('cg-1', '第一句')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句'))
  at.quotas.mockReturnValue(stuck.promise)
  const saying = groups.say('cg-1', '@Codex 查', undefined, [], true)
  await sleep(300)
  expect(await sent()).toBe(false)
  expect(await at.texts()).toHaveLength(1)
  stuck.resolve([quota('claude', 'out')])
  expect(await saying).toBe('ok')
  await until(async () => expect(await sent()).toBe(true))
  expect(await at.texts()).toHaveLength(1)
  await groups.halt('cg-1')
})

/** 额度用完时点名直接派出去的活：脚本等到「放行」才退出。 */
async function direct(code = 0, wait = true) {
  const at = await setup(), groups = at.open()
  await mkdir(join(at.home, 'bin'))
  command(join(at.home, 'bin', 'codex-worker'), `#!/usr/bin/env node
const fs = require('node:fs')
fs.writeFileSync('派活', JSON.stringify({ pid: process.pid, session: process.env.CLAUDE_CODE_SESSION_ID }))
if (${!wait}) process.exit(${code})
setInterval(() => { if (fs.existsSync('放行')) process.exit(${code}) }, 5)
setTimeout(() => process.exit(1), 15000)`)
  at.quotas.mockResolvedValue([quota('claude', 'out')])
  expect(await groups.say('cg-1', '@Codex 查', undefined, [], true)).toBe('ok')
  await until(async () => expect(await readFile(join(at.dir, '派活'), 'utf8')).toContain('}'))
  const { pid, session } = JSON.parse(await readFile(join(at.dir, '派活'), 'utf8')) as { pid: number; session: string }
  // 和真脚本一样，跑起来以后才记开始时间；记在派出之前，机器慢时会比派出早一秒以上，就认不出是这一件。
  const startedAt = Date.now()
  const record = (state: 'running' | 'done') => at.runs.splice(0, 1, { id: 'codex-worker/20261220-123456-' + pid, agent: 'codex', role: 'read', session, state, dir: at.dir,
    startedAt, lastAt: Date.now(), ...(state === 'done' && { endedAt: Date.now(), exitCode: 0 }), model: '', steps: [], files: 0, title: '查' })
  // 直接看记录，不取群聊：取群聊本身就会查一遍。
  const log = () => groups['log']('cg-1')
  const exited = () => until(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u))
  return { ...at, groups, record, log, exited, release: () => writeFile(join(at.dir, '放行'), '') }
}

it('直接派的活一退出就汇报，不等三秒一次的检查，也只汇报一条', async () => {
  const at = await direct()
  at.record('running')
  await at.groups.groups()
  at.record('done')
  const began = performance.now()
  await at.release()
  await until(async () => expect((await at.log()).some(m => m.kind === 'report')).toBe(true))
  expect(performance.now() - began).toBeLessThan(1_000)
  await sleep(3_300)
  await at.groups.groups()
  expect((await at.log()).filter(m => m.run)).toHaveLength(1)
  expect((await at.entry()).direct).toBeUndefined()
})

it('脚本退出了但记录还没写完：不提前说没有结果，写完后照常汇报一条', async () => {
  const at = await direct()
  at.record('running')
  await at.groups.groups()
  await at.release()
  await at.exited()
  await sleep(200)
  expect((await at.log()).filter(m => m.missed || m.run)).toEqual([])
  at.record('done')
  await until(async () => expect((await at.log()).filter(m => m.run)).toHaveLength(1))
  expect((await at.log()).some(m => m.missed)).toBe(false)
})

it('脚本一启动就退出：先写已经派给谁，再说没有留下记录，各一条', async () => {
  const at = await direct(1, false)
  const began = performance.now()
  await until(async () => expect((await at.log()).some(m => m.missed)).toBe(true))
  expect(performance.now() - began).toBeLessThan(1_000)
  expect((await at.log()).filter(m => m.from !== 'me').map(m => m.text)).toEqual([expect.stringContaining('已经直接派给 Codex'), expect.stringContaining('没有留下派活记录')])
})

const live = (groups: ReturnType<Awaited<ReturnType<typeof setup>>['open']>, key = 'cg-1') => groups['live'].get(key)
const events = (...rows: unknown[]) => '事件：' + JSON.stringify(rows)
const assistant = (...content: unknown[]) => ({ type: 'assistant', message: { role: 'assistant', model: 'x', content } })
const over = { type: 'result', subtype: 'success', is_error: false, result: '' }

it('群里多了话、一轮开始结束、那行字变了都通知，只带群编号；没有变化不通知', async () => {
  const at = await setup([{ key: 'cg-1', name: '甲', chats: [{ dir: '', hidden: false }] }, { key: 'cg-2', name: '乙', chats: [{ dir: '', hidden: false }] }])
  const other = join(at.home, 'other')
  await mkdir(other)
  at.source[0]!.chats[0]!.dir = at.dir
  at.source[1]!.chats[0]!.dir = other
  const groups = at.open(), seen: { last: string | undefined; doing: string | undefined; busy: boolean }[] = []
  at.changed.mockImplementation(key => {
    const turn = live(groups, key)?.turn
    void groups['log'](key).then(log => { seen.push({ last: log.at(-1)?.text, doing: turn?.text, busy: !!turn }) })
  })
  await groups.say('cg-1', events(assistant({ type: 'tool_use', id: '甲', name: 'Bash', input: { command: 'ls', description: '看看有哪些文件' } })))
  await until(() => expect(seen.at(-1)).toMatchObject({ doing: '看看有哪些文件', busy: true }))
  const { stdout } = live(groups)!.child
  // 用量、重复的说明都不改变页面上的东西。
  const count = at.changed.mock.calls.length
  for (let i = 0; i < 3; i++) stdout.emit('data', JSON.stringify(assistant({ type: 'tool_use', id: '甲', name: 'Bash', input: { command: 'ls', description: '看看有哪些文件' } })) + '\n')
  await live(groups)!.events()
  expect(at.changed.mock.calls.length).toBe(count)
  stdout.emit('data', JSON.stringify(assistant({ type: 'text', text: '【汇报】看完了' })) + '\n')
  await until(() => expect(seen.at(-1)).toMatchObject({ last: '看完了', busy: true }))
  stdout.emit('data', JSON.stringify(over) + '\n')
  await until(() => expect(seen.at(-1)).toMatchObject({ last: '看完了', busy: false }))
  expect(new Set(at.changed.mock.calls.map(args => JSON.stringify(args)))).toEqual(new Set(['["cg-1"]']))
  await groups.say('cg-2', '你好')
  expect(at.changed).toHaveBeenCalledWith('cg-2')
  await until(() => expect(groups.count).toBe(0))
  await groups.shutdown()
  const closed = at.changed.mock.calls.length
  await sleep(100)
  expect(at.changed.mock.calls.length).toBe(closed)
})

it('派出去的活开始、换了状态才通知，一直没变就不通知', async () => {
  const at = await setup()
  let now = Date.now()
  const groups = at.open(() => now)
  await groups.say('cg-1', '第一句')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句'))
  await until(() => expect(groups.count).toBe(0))
  const check = async () => {
    at.changed.mockClear()
    now += 2_000
    await groups.groups()
    return at.changed.mock.calls
  }
  await check()
  expect(await check()).toEqual([])
  at.runs.push({ id: 'codex-worker/1', agent: 'codex', role: 'write', session: await at.session(), state: 'running', dir: at.dir, startedAt: now, lastAt: now, model: '', steps: [], files: 0, title: '改' })
  expect(await check()).toEqual([['cg-1']])
  at.runs[0]!.lastAt = now
  expect(await check()).toEqual([])
  at.runs[0]!.gate = 'check'
  expect(await check()).toEqual([['cg-1']])
  at.runs[0]!.state = 'lost'
  expect(await check()).toEqual([['cg-1']])
  // 确认断了以后群里多一条说明，再往后就没有变化了。
  await check()
  expect(await check()).toEqual([])
})

it('Claude 意外退出、压缩开始和结束也通知', async () => {
  const at = await setup(), groups = at.open()
  await writeFile(join(at.dir, '等压缩'), '')
  await groups.say('cg-1', '第一句')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句'))
  await until(() => expect(groups.count).toBe(0))
  const seen: boolean[] = []
  at.changed.mockImplementation(() => { seen.push(groups.count > 0) })
  const compacting = groups.compact('cg-1')
  await until(() => expect(seen.at(-1)).toBe(true))
  await rm(join(at.dir, '等压缩'))
  expect(await compacting).toBe('ok')
  await until(() => expect(seen.at(-1)).toBe(false))
  at.changed.mockReset()
  live(groups)!.child.kill('SIGKILL')
  await until(() => expect(at.changed).toHaveBeenCalledWith('cg-1'))
})

it('通知从后台一直送到页面，内容只有群编号，取消以后不再收', async () => {
  const home = await mkdtemp(join(tmpdir(), 'group-changed-'))
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const store = join(home, 'groups'), key = 'dir:' + home
  await mkdir(store)
  await writeFile(join(store, 'groups.json'), JSON.stringify({ [key]: { models: {}, added: '网店', dir: home } }))
  await writeFile(join(store, createHash('sha256').update(key).digest('hex').slice(0, 24) + '.jsonl'), JSON.stringify({ id: '甲', at: 0, from: 'me', kind: 'say', text: '甲', task: 'new' }) + '\n')
  const host = await standaloneFixture(home)
  cleanups.push(async () => host.dispose())
  const bridge = host.bridge.dispatch!, listener = vi.fn(), send = vi.spyOn(host.window.webContents, 'send')
  const off = bridge.onGroupChanged!(listener)
  // 问进度不启动助手，走完整的预加载和主进程通道。
  expect(await bridge.say(key, '进度怎么样', undefined, [], false, undefined, '甲')).toBe('ok')
  expect(new Set(listener.mock.calls.map(args => JSON.stringify(args)))).toEqual(new Set([JSON.stringify([key])]))
  expect(send.mock.calls.filter(([name]) => name === 'monitor:group-changed').every(args => args.length === 2 && args[1] === key)).toBe(true)
  off()
  const count = listener.mock.calls.length
  host.window.webContents.send('monitor:group-changed', key)
  expect(listener).toHaveBeenCalledTimes(count)
})

const tool = (id: string, name: string, input: object) => assistant({ type: 'tool_use', id, name, input })
const result = (...ids: string[]) => ({ type: 'user', message: { role: 'user', content: ids.map(id => ({ type: 'tool_result', tool_use_id: id, content: '好' })) } })
/** 开一轮一直干着的，之后由测试逐条喂 Claude 的输出，看页面上那行字。 */
async function doing(text = '一直干') {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', text)
  const line = async () => (await groups.chat('cg-1'))!.claude
  const board = async () => (await groups.board())!.items.find(item => item.kind === 'running')?.text
  const feed = async (...rows: unknown[]) => {
    const now = live(groups)!
    now.child.stdout.emit('data', rows.map(row => JSON.stringify(row) + '\n').join(''))
    await now.events()
  }
  return { ...at, groups, line, board, feed }
}

it('那行字照实写：收到话、每种没写说明的步骤、有说明的照旧，总看板一起变', async () => {
  const at = await doing(), { feed, line, board } = at
  await until(async () => expect((await line())!.text).toBe('收到了，正在想'))
  expect(await board()).toBe('收到了，正在想')
  let last = (await line())!.stepAt!
  expect(last).toBeGreaterThan(0)
  for (const [name, input, text] of [
    ['Read', { file_path: '/项目/页面/登录.ts' }, '正在看 登录.ts'], ['Read', {}, '正在看文件'],
    ['Edit', { file_path: '/项目/login.ts', old_string: '甲', new_string: '乙' }, '正在改 login.ts'], ['Write', { file_path: '/项目/a.md', content: '甲' }, '正在改 a.md'],
    ['MultiEdit', { file_path: '/项目/b.md' }, '正在改 b.md'], ['NotebookEdit', { notebook_path: '/项目/c.ipynb' }, '正在改 c.ipynb'],
    ['Grep', { pattern: '登录' }, '正在找'], ['Glob', { pattern: '**' }, '正在找'], ['LS', { path: '/项目' }, '正在找'],
    ['Bash', { command: 'pnpm test' }, '正在跑命令'], ['Bash', { command: 'pnpm test', description: '跑一遍检查' }, '跑一遍检查'], ['Bash', { command: 'ls', description: '  ' }, '正在跑命令'],
    ['WebFetch', { url: 'https://example.com/a' }, '正在查网页'], ['WebSearch', { query: '甲' }, '正在查网页'],
    ['Agent', { prompt: '查' }, '交给子助手在做'], ['Task', { prompt: '查', description: '查登录慢' }, '查登录慢'], ['mcp__甲__乙', { 参数: 1 }, '正在处理'],
  ] as const) {
    await sleep(2)
    await feed(tool(name + JSON.stringify(input), name, input))
    const now = (await line())!
    expect(now.text, name).toBe(text)
    expect(now.stepAt, '换了一步要重新计时').toBeGreaterThan(last)
    expect(await board(), name).toBe(text)
    last = now.stepAt!
  }
  // 子助手自己的步骤不算它在做的。
  await feed({ ...tool('子', 'Read', { file_path: '/项目/子.ts' }), parent_tool_use_id: '甲' })
  expect((await line())!.text).toBe('正在处理')
  expect(Object.keys((await line())!).sort()).toEqual(['lastAt', 'startedAt', 'stepAt', 'task', 'text'])
  await at.groups.halt('cg-1')
})

it('结果都回来一秒内没有新的一步才写正在想，还有别的在跑就写那一步', async () => {
  const { feed, line, groups, changed } = await doing()
  await feed(tool('甲', 'Bash', { command: 'pnpm test' }))
  const began = (await line())!.stepAt
  await sleep(5)
  await feed(tool('乙', 'Read', { file_path: '/项目/a.md' }))
  await feed(result('乙'))
  expect(await line()).toMatchObject({ text: '正在跑命令', stepAt: began })
  await feed(result('甲'))
  await sleep(300)
  expect((await line())!.text, '不马上跳').toBe('正在跑命令')
  await feed(tool('丙', 'Read', { file_path: '/项目/b.md' }))
  await sleep(1_100)
  expect((await line())!.text, '一秒内有了新的一步').toBe('正在看 b.md')
  await feed(result('丙'))
  changed.mockClear()
  await until(async () => expect((await line())!.text).toBe('正在想'))
  expect(changed).toHaveBeenCalledWith('cg-1')
  expect((await line())!.stepAt).toBeGreaterThan(began!)
  await groups.halt('cg-1')
})

it('点了都停下、压缩对话期间那行字不动，压缩完接着更新', async () => {
  const { feed, line, groups, changed } = await doing()
  await feed(tool('甲', 'Read', { file_path: '/项目/a.md' }), result('甲'), { type: 'system', subtype: 'status', status: 'compacting' })
  await feed(tool('乙', 'Read', { file_path: '/项目/b.md' }))
  await sleep(1_200)
  expect((await line())!.text).toBe('正在看 a.md')
  await feed({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 10, post_tokens: 5 } })
  await until(async () => expect((await line())!.text).toBe('正在想'))
  await feed(tool('丙', 'Read', { file_path: '/项目/c.md' }), result('丙'))
  const stopping = live(groups)!
  await groups.halt('cg-1')
  const { text } = stopping.turn!
  changed.mockClear()
  stopping.child.stdout.emit('data', JSON.stringify(tool('丁', 'Read', { file_path: '/项目/d.md' })) + '\n')
  await stopping.events()
  await sleep(1_200)
  expect(stopping.turn!.text).toBe(text)
  expect(changed).not.toHaveBeenCalled()
})

it('命令原文、完整路径、像密钥的内容都不进那行字，页面取到的数据里也没有', async () => {
  const at = await doing(), { feed, line, board, groups } = at
  // 拼出来的假密钥，免得被当成真的。
  const key = 'sk-' + 'test0'.repeat(6), pass = 'hun' + 'ter2x', long = 'a1b2c3d4'.repeat(5)
  const command = `curl -H "Authorization: Bearer ${key}" https://example.com --password ${pass}`
  const home = '/Users/' + 'someone'
  for (const [name, input, text] of [
    ['Bash', { command }, '正在跑命令'],
    ['Bash', { command, description: '用 ' + key + ' 登录' }, '正在跑命令'],
    ['Bash', { command, description: '密码：' + pass }, '正在跑命令'],
    ['Bash', { command, description: '用 ' + pass + ' 登录' }, '正在跑命令'],
    ['Bash', { command: 'pnpm  test\npnpm build', description: '先跑 pnpm build 看看' }, '正在跑命令'],
    ['Bash', { command: 'deploy ' + long, description: '带上 ' + long }, '正在跑命令'],
    ['Bash', { command: 'ls', description: `看看 ${home}/work/shop 里有什么` }, '看看 shop 里有什么'],
    ['Bash', { command: 'ls', description: '看看 ~/work/shop/a.md 和 file:///private/tmp/x.log，前端/后端/测试都看' }, '看看 a.md 和 x.log，前端/后端/测试都看'],
    ['Read', { file_path: `${home}/${key}/说明.md` }, '正在看 说明.md'],
    ['Read', { file_path: `${home}/${key}` }, '正在看文件'], ['Write', { file_path: '/甲/' + long + '.txt' }, '正在改文件'],
    ['Read', { file_path: '/甲/第一行\n第二行.md' }, '正在看 第一行 第二行.md'],
    ['WebFetch', { url: 'https://example.com/?token=' + key }, '正在查网页'],
    ['mcp__甲__乙', { token: key }, '正在处理'],
  ] as const) {
    await feed(tool(name + JSON.stringify(input), name, input))
    expect((await line())!.text).toBe(text)
    expect(await board()).not.toMatch(/sk-|\/Users\//u)
  }
  await feed(assistant({ type: 'text', text: `我先看 ${home}/work/shop/a.md` }))
  expect((await line())!.text).toBe('我先看 a.md')
  await feed(assistant({ type: 'text', text: '接口的 token=' + key }))
  expect((await line())!.text).toBe('正在处理')
  const seen = JSON.stringify([await groups.chat('cg-1'), await groups.board(), await groups.groups()])
  for (const secret of [key, pass, long, 'curl', home + '/work']) expect(seen).not.toContain(secret)
  await groups.halt('cg-1')
})

// 都是编出来的，没有一个是真的。
const fake = 'hun' + 'ter2x', letters = 'abcdefgh'.repeat(4), someone = '/Users/' + 'someone'

it('说明抄了命令里的一段、命令里带着各种写法的密码，就退回按工具写的那句', () => {
  const run = (command: string, description: string) => toolLine('Bash', { command, description })
  for (const [command, description] of [
    [`cd /a/b && curl -u admin:${fake} https://a.b | jq .`, `curl -u admin:${fake} https://a.b`],
    ['git push origin main --force', 'git push origin main'], ['git push origin main --force', '先 Git push origin 再看'],
    ['cd web; npm test', '跑npm test看看'], ['cat a.txt || ls -la', '先 ls -la'], ['echo "甲 乙" > a.txt', 'echo 甲 乙 > a.txt'],
    ['docker run \\\n --rm demo', 'docker run --rm demo'],
    ...[`curl -u admin:${fake} https://a.b`, `curl -sSu 'admin:${fake}' https://a.b`, `curl -uadmin:${fake} https://a.b`, `curl --user admin:${fake} https://a.b`, `curl --proxy-user=admin:${fake} https://a.b`,
      `mysql -uroot -p${fake} shop`, `mysql -h db -u root -p'${fake}' shop`, `/usr/bin/mysqldump \\\n -p${fake} shop`, `mysql -u root -p ${fake}`, `sshpass -p${fake} ssh a@b.c`, `docker login -u a -p ${fake}`, `redis-cli -h db -a ${fake}`,
      `zip -P ${fake} a.zip a`, `$DB -p${fake} shop`, `smbclient -U 'admin%${fake}' //a/b`, `echo '密码 ${fake}' > a.txt`, '甲\n'.repeat(15_000) + `curl -H "token: ${fake}" https://a.b`].map(command => [command, `用 ${fake} 连数据库`] as const),
  ] as const) expect(run(command, description), command.slice(-80)).toBe('正在跑命令')
  // 平常的说明照旧显示，这些写法不是密码。
  for (const [command, description] of [
    ['git push origin main --force', '推到远端'], ['pnpm test -- --run', '跑一遍 login 的检查'], ['date -u +%H:%M:%S', '看现在几点'], ['docker run -u 1000:1000 -p8080:80 demo', '起一个演示'],
    ['mkdir -p src/a && cp -pR a src/a', '建好文件夹'], ["find . -path './a' -print", '找一找 a'], ['open -u https://a.b', '打开页面'],
    ['pnpm test login', '检查密码是否正确'], ['pnpm test login', '看看密码为什么不对'], ['pnpm test login', '修改密码页面'], ['pwd\ngit status', '看看改了什么'], ['grep -rn "密码" src password token', '找密码在哪用到'], ['pnpm test', '看 "密码" 页面'], ['pnpm test', 'Check token usage'], ['pnpm test', '看 token 用量'],
  ] as const) expect(run(command, description), command).toBe(description)
})

it('Claude 自己说的话里带着密码、整条命令、长串字母，也不显示出来', () => {
  for (const text of [
    `密码是 ${fake}`, `密码是${fake}，先登录`, '密码是芝麻开门', '口令「芝麻开门」', `口令「${fake}」`, `数据库密码 ${fake}`, `密码用的是 ${fake}`, `密码改成 ${fake} 再试`, `账号密码（admin/${fake}）`, `验证码 ${'1234' + '56'}`,
    `API key ${fake}`, `api_key 是 ${fake}`, `key ${fake} 能用`, `token 是 ${letters.slice(0, 10)}`, `The password is ${fake}`, `用 ${fake} 当密码`,
    `我先跑 \`curl -u admin:${fake} https://a.b\``, `先试 mysql -uroot -p${fake}`, `带上 ${letters}`, `带上 ${letters.toUpperCase()}`,
  ]) expect(plainLine(text), text).toBeUndefined()
  for (const [text, line] of [
    ['我先跑 `git push origin main` 看看', '我先跑 命令 看看'], ['我先看 `login.ts` 再改', '我先看 `login.ts` 再改'],
    ['密码页面改好了，接着改「登录」', '密码页面改好了，接着改「登录」'], ['点「密码」和「登录」都没反应', '点「密码」和「登录」都没反应'], ['主键 key 要改名', '主键 key 要改名'],
  ] as const) expect(plainLine(text)).toBe(line)
})

it('带空格的、第一段是中文的、从 $HOME 和盘符写起的完整路径，都只留最后一级；分不清到哪为止就不显示', () => {
  for (const [text, line] of [
    [`看「${someone}/My Documents/合同/甲.docx」`, '看甲.docx'], [`看 "${someone}/My Documents/合同/甲 乙.docx" 写了什么`, '看 甲 乙.docx 写了什么'], [`看 \`~/My Documents/合同/甲.docx\``, '看 甲.docx'],
    [`看 ${someone}/My\\ Documents/合同/甲.docx`, undefined], [`看 ${someone}/My Documents/合同/甲.docx`, undefined], [`看 ${someone}/a.md 再看 src/b.md`, '看 a.md 再看 src/b.md'],
    ['看 /项目/页面/登录.ts', '看 登录.ts'], ['看 $HOME/work/a.md 和 ${HOME}/work/b.md', '看 a.md 和 b.md'], ['看 "$HOME/my work/a.md"', '看 a.md'], ['看 ~someone/work/a.md', '看 a.md'],
    ['看 C:\\Users\\someone\\合同\\甲.docx', '看 甲.docx'], ['看 C:/Users/alice/甲.docx', '看 甲.docx'], ['看 "C:\\Users\\some one\\甲.docx"', '看 甲.docx'], ['看 \\\\server\\share\\甲.docx', '看 甲.docx'],
    [`看${someone}/work/a.md`, '看a.md'], [`看 ${someone}/work/shop/ 里有什么`, '看 shop 里有什么'],
    ['前端/后端/测试都看，「前端」/后端/测试也看', '前端/后端/测试都看，「前端」/后端/测试也看'], ['看 https://example.com/a/b 写了什么', '看 https://example.com/a/b 写了什么'], ['接口 /login 报错', '接口 /login 报错'],
  ] as const) expect(plainLine(text), text).toBe(line)
})

it('干到一半插话不改那行字；后台交回和重启接着干的不写收到了', async () => {
  const { feed, line, groups, texts } = await doing()
  await feed(tool('甲', 'Bash', { command: 'ls' }))
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await texts()).toHaveLength(2))
  await sleep(100)
  expect((await line())!.text).toBe('正在跑命令')
  await feed(over, over)
  await until(async () => expect(await line()).toBeUndefined())
  await feed({ type: 'control_request', request_id: 'ask', request: { subtype: 'hook_callback', input: { hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>\n<task-id>甲</task-id>\n</task-notification>' } } }, { type: 'system', subtype: 'init' })
  expect((await line())!.text).toBe('')
  await groups.halt('cg-1')
})

const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
interface Idle { live: Map<string, { child: ChildProcessWithoutNullStreams; auto?: object; events: () => Promise<void> }>; options: { idleMs?: number | undefined }; sweep: () => Promise<unknown>; swept: number; rest: (live: unknown) => void }

it('歇着时规则、设置、连接器、Claude 命令行、模型或上限变了，下一句换新进程；没变就接着用', async () => {
  const at = await setup(), groups = at.open()
  const outside = join(at.home, '规则原文.md')
  await mkdir(join(at.home, '.claude'), { recursive: true })
  await writeFile(outside, '旧')
  await symlink(outside, join(at.home, '.claude/CLAUDE.md'))
  let said = 0
  const reopened = async () => {
    const before = said ? (await at.calls()).length : 0, text = `第${++said}句`
    expect(await groups.say('cg-1', text)).toBe('ok')
    await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：' + text))
    await until(() => expect(groups.count).toBe(0))
    return (await at.calls()).length - before
  }
  expect(await reopened()).toBe(1)
  expect(await reopened(), '什么都没变').toBe(0)
  const files: [string, string][] = [
    [outside, '新的规则'], [join(at.home, '.claude/settings.json'), '{}'], [join(at.home, '.claude/rules/写法.md'), '规则'],
    [join(at.home, '.claude.json'), JSON.stringify({ mcpServers: { 甲: {} } })],
    [join(at.home, '.claude.json'), JSON.stringify({ mcpServers: { 甲: {} }, projects: { [at.dir]: { mcpServers: { 乙: {} } } } })],
    [join(at.dir, 'CLAUDE.md'), '规则'], [join(at.dir, 'CLAUDE.local.md'), '规则'], [join(at.dir, 'AGENTS.md'), '规则'], [join(at.home, 'CLAUDE.md'), '上一层的规则'],
    [join(at.dir, '.claude/settings.json'), '{}'], [join(at.dir, '.claude/settings.local.json'), '{}'], [join(at.dir, '.mcp.json'), '{}'],
  ]
  for (const [path, text] of files) {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, text)
    expect(await reopened(), path).toBe(1)
    expect(await reopened(), path + ' 没再变').toBe(0)
  }
  // Claude 自己每次运行都会改这个文件里别的内容，不算连接器变了。
  await writeFile(join(at.home, '.claude.json'), JSON.stringify({ numStartups: 9, mcpServers: { 甲: {} }, projects: { [at.dir]: { lastCost: 1, mcpServers: { 乙: {} } } } }))
  expect(await reopened(), '无关内容').toBe(0)
  await rm(join(at.dir, '.mcp.json'))
  expect(await reopened(), '删掉也算变了').toBe(1)
  // 第一次在某个文件夹里运行，Claude 会补一份空的登记。
  await writeFile(join(at.home, '.claude.json'), JSON.stringify({ mcpServers: { 甲: {} } }))
  expect(await reopened(), '项目的连接器删掉了').toBe(1)
  const empty = { mcpServers: {}, enabledMcpjsonServers: [], disabledMcpjsonServers: [], disabledMcpServers: [] }
  await writeFile(join(at.home, '.claude.json'), JSON.stringify({ mcpServers: { 甲: {} }, projects: { [at.dir]: empty } }))
  expect(await reopened(), '多了一份空的登记').toBe(0)
  await writeFile(join(at.home, '.claude.json'), JSON.stringify({ mcpServers: { 甲: {} }, projects: { [at.dir]: { ...empty, disabledMcpjsonServers: ['乙'] } } }))
  expect(await reopened(), '关掉了一个连接器').toBe(1)
  const ready = await at.available()
  at.available.mockResolvedValue({ ...ready, binary: { ...ready.binary, revision: '新版本' } })
  expect(await reopened(), 'Claude 换了版本').toBe(1)
  const { lead } = chosen
  try {
    chosen.lead = { ...lead, model: 'opus' }
    expect(await reopened(), '模型').toBe(1)
    chosen.lead = { ...chosen.lead, context: 200_000 }
    expect(await reopened(), '上限').toBe(1)
  } finally { chosen.lead = lead }
})

it('歇着时别处接着用过同一段对话，下一句重开来读；刚歇下几秒里补写的不算', async () => {
  const at = await setup(), groups = at.open()
  const say = async (text: string) => {
    await groups.say('cg-1', text)
    await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：' + text))
    await until(() => expect(groups.count).toBe(0))
  }
  await say('第一句')
  const log = join(at.project, await at.session() + '.jsonl')
  await appendFile(log, '{"type":"补写"}\n')
  await sleep(3_500)
  await say('第二句')
  expect(await at.calls()).toHaveLength(1)
  await sleep(3_500)
  await appendFile(log, '{"type":"别处写的"}\n')
  await say('第三句')
  expect(await at.calls()).toHaveLength(2)
  // 同一段对话始终只有一个进程。
  expect((await at.calls()).filter(({ pid }) => alive(pid))).toHaveLength(1)
}, 15_000)

it('最多留三个歇着的，多出来先关歇得最久的；在忙的不算也不关；关掉 Claude 时歇着的马上关', async () => {
  const at = await setup()
  for (const key of ['cg-2', 'cg-3', 'cg-4', 'cg-5', 'cg-6']) {
    const dir = join(at.home, key)
    await mkdir(dir)
    at.source.push({ key, name: key, chats: [{ dir, hidden: false }] })
  }
  const groups = at.open(), { live } = groups as unknown as Idle, pids = new Map<string, number>()
  const say = async (key: string, text = '你好') => {
    expect(await groups.say(key, text)).toBe('ok')
    pids.set(key, live.get(key)!.child.pid!)
    if (text === '你好') await until(async () => expect((await groups.chat(key))!.claude).toBeUndefined())
  }
  const open = () => [...pids].filter(([, pid]) => alive(pid)).map(([key]) => key)
  await say('cg-1', '一直干')
  for (const key of ['cg-2', 'cg-3', 'cg-4']) await say(key)
  await sleep(200)
  expect(open()).toEqual(['cg-1', 'cg-2', 'cg-3', 'cg-4'])
  // 又说了一句，就不再是歇得最久的。
  await say('cg-2')
  await say('cg-5')
  await until(() => expect(open()).toEqual(['cg-1', 'cg-2', 'cg-4', 'cg-5']))
  await say('cg-3')
  await until(() => expect(open()).toEqual(['cg-1', 'cg-2', 'cg-3', 'cg-5']))
  await groups.halt('cg-5')
  expect(open()).toEqual(['cg-1', 'cg-2', 'cg-3'])
  at.disabled.push('claude')
  groups.closeIdle()
  await until(() => expect(open()).toEqual(['cg-1']))
  live.get('cg-1')!.child.stdout.emit('data', JSON.stringify(over) + '\n')
  await until(() => expect(open()).toEqual([]))
}, 15_000)

it('普通群歇五分钟再关，自动开工的仍是二十秒', async () => {
  const at = await setup(), groups = at.open(), inner = groups as unknown as Idle
  inner.options.idleMs = undefined
  const timer = vi.spyOn(globalThis, 'setTimeout')
  cleanups.push(async () => timer.mockRestore())
  await groups.say('cg-1', '你好')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：你好'))
  await until(() => expect(groups.count).toBe(0))
  const live = inner.live.get('cg-1')!, waits = () => {
    timer.mockClear()
    inner.rest(live)
    return timer.mock.calls.map(([, ms]) => ms)
  }
  expect(waits()).toEqual([5 * MINUTE])
  live.auto = { key: 'cg-1', copy: '', pending: false }
  expect(waits()).toEqual([20_000])
  delete live.auto
})

it('只看和动手来回换，用的是同一个进程，该拦的照样拦，额度也照带', async () => {
  const at = await setup(), groups = at.open()
  at.quotas.mockResolvedValue([quota('codex', 'low')])
  const edit = '动手：' + JSON.stringify({ tool_name: 'Edit', tool_input: {} })
  const blocked = async (look: boolean) => {
    const answers = async () => (await at.said(groups)).filter(([from, kind]) => from === 'claude' && kind === 'say')
    const before = (await answers()).length
    await groups.say('cg-1', edit, undefined, undefined, look)
    await until(async () => expect((await answers()).length).toBe(before + 1))
    await until(() => expect(groups.count).toBe(0))
    return (await answers()).at(-1)![2]!.includes('只看不改')
  }
  expect(await blocked(true)).toBe(true)
  expect(await blocked(false)).toBe(false)
  expect(await blocked(true)).toBe(true)
  expect(await at.calls()).toHaveLength(1)
  expect((await at.texts()).every(text => text.startsWith('（额度：'))).toBe(true)
})

it('歇着时退出，重开后不重复发', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '第一句')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句'))
  await until(() => expect(groups.count).toBe(0))
  const [{ pid }] = await at.calls() as [{ pid: number }]
  expect(alive(pid)).toBe(true)
  await groups.shutdown()
  await until(() => expect(alive(pid)).toBe(false))
  const again = at.open()
  await again.resume()
  await sleep(300)
  expect(await at.texts()).toEqual(['第一句'])
  await again.say('cg-1', '第二句')
  await until(async () => expect((await at.said(again)).at(-1)![2]).toBe('答：第二句'))
  expect(await at.texts()).toEqual(['第一句', '第二句'])
})

it('歇着时不再每三秒检查；歇下后的最后一次用量照样统计，只多统计一次', async () => {
  const at = await setup()
  let now = Date.now()
  const group = vi.fn(async () => undefined), reader = { group, effect: async () => undefined } as unknown as MonitorUsageReader
  const groups = at.open(() => now, undefined, undefined, 60_000, reader), inner = groups as unknown as Idle
  await groups.say('cg-1', '一直干')
  await sleep(100)
  at.state.mockClear()
  await sleep(3_300)
  expect(at.state.mock.calls.length, '在忙时照旧检查').toBeGreaterThan(0)
  now += 40_000
  await inner.sweep()
  await sleep(50)
  now += 5_000
  // 只有一轮结束，没有新的话。
  const live = inner.live.get('cg-1')!
  live.child.stdout.emit('data', JSON.stringify(over) + '\n')
  await live.events()
  expect(groups.count).toBe(0)
  await sleep(100)
  at.state.mockClear()
  await sleep(6_500)
  expect(at.state).not.toHaveBeenCalled()
  const measured = async () => {
    group.mockClear()
    now += 31_000
    await inner.sweep()
    await sleep(100)
    return group.mock.calls.length
  }
  expect(await measured()).toBe(1)
  expect(await measured()).toBe(0)
  expect(inner.live.has('cg-1')).toBe(true)
}, 20_000)

it('全新的文件夹里连说两句，Claude 第一次运行才建出空的连接器登记，不用重开', async () => {
  const at = await setup(), groups = at.open()
  for (const text of ['第一句', '第二句']) {
    expect(await groups.say('cg-1', text)).toBe('ok')
    await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：' + text))
    await until(() => expect(groups.count).toBe(0))
    await writeFile(join(at.home, '.claude.json'), JSON.stringify({ mcpServers: {}, projects: { [at.dir]: { mcpServers: {}, enabledMcpjsonServers: [], disabledMcpjsonServers: [] } } }))
  }
  expect(await at.calls()).toHaveLength(1)
})

it('歇着或正在干时改了默认分工，下一句还是同一个进程，派活读到新的', async () => {
  const at = await setup(), groups = at.open(), path = join(at.home, 'agent-tools/roles.json')
  Object.assign(Reflect.get(groups, 'options'), { forGroup: () => ({ proposal: { bots: [], parts: [], done: [] } }) })
  await mkdir(join(at.home, 'agent-tools'), { recursive: true })
  const choose = (model: string) => writeFile(path, JSON.stringify({ version: 1, roles: Object.fromEntries(['codex-write', 'codex-review', 'agy-read'].map(role => [role, { model }])) }))
  const seen = async () => JSON.parse(await readFile((await at.calls())[0]!.rolesFile, 'utf8')).roles
  await choose('旧模型')
  expect(await groups.say('cg-1', '第一句')).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句'))
  await until(() => expect(groups.count).toBe(0))
  expect((await seen())['codex-write']).toEqual({ model: '旧模型' })
  for (const model of ['歇着时改的', '干活时改的']) {
    await choose(model)
    expect(await groups.say('cg-1', '一直干')).toBe('ok')
    expect(await seen()).toEqual({ 'codex-write': { model }, 'codex-review': { model }, 'agy-read': { model } })
  }
  expect(await at.calls()).toHaveLength(1)
  await groups.halt('cg-1')
})

it('歇着时项目文件夹被搬走，下一句就说不在了；原处换了另一个文件夹，换新进程', async () => {
  const at = await setup(), groups = at.open(), moved = at.dir + '-搬走'
  const say = async (text: string) => {
    expect(await groups.say('cg-1', text)).toBe('ok')
    await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：' + text))
    await until(() => expect(groups.count).toBe(0))
  }
  await say('第一句')
  const [{ pid }] = await at.calls() as [{ pid: number }]
  await rename(at.dir, moved)
  expect(await groups.say('cg-1', '第二句')).toBe('folder-missing')
  expect(alive(pid)).toBe(false)
  expect(await at.texts()).toEqual(['第一句'])
  await rename(moved, at.dir)
  await say('第三句')
  expect(await at.calls()).toHaveLength(2)
  await rename(at.dir, moved)
  await mkdir(at.dir)
  await say('第四句')
  expect(await at.calls()).toHaveLength(3)
  await say('第五句')
  expect(await at.calls()).toHaveLength(3)
})

it('歇着时停下只收掉进程，不说都停下了；还有派出去的活就照旧说', async () => {
  const at = await setup(), groups = at.open()
  const say = async (text: string) => {
    await groups.say('cg-1', text)
    await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：' + text))
    await until(() => expect(groups.count).toBe(0))
  }
  await say('第一句')
  expect(await groups.halt('cg-1')).toBe(true)
  expect((await at.said(groups)).at(-1)![2]).toBe('答：第一句')
  expect((await at.calls()).some(({ pid }) => alive(pid))).toBe(false)
  await say('第二句')
  const now = Date.now()
  at.runs.push({ id: 'codex-worker/1', session: await at.session(), agent: 'codex', role: 'write', title: '改查询', dir: at.dir, state: 'running', startedAt: now, lastAt: now } as never)
  expect(await groups.halt('cg-1')).toBe(true)
  expect((await at.said(groups)).at(-1)![1]).toBe('stopped')
})
