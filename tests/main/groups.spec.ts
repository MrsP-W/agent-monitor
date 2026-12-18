import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Dispatch } from '../../src/main/dispatch.ts'
import { formatRunMessage, Groups, parseSpeech, plainReport, renderPreviewImage, reviewBlockerCount, rulesWith, SHUTDOWN_WAIT_MS } from '../../src/main/groups.ts'
import { defaultContextLimit, maxGroupFileBytes, maxGroupFiles, openAsks, type DispatchProjectSource, type DispatchRun, type GroupMessage } from '../../src/shared/dispatch.ts'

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

const follow = { model: 'default', effort: 'default', context: defaultContextLimit as number }
const chosen = { lead: follow, ui: { model: 'fable', effort: 'default' } }
afterEach(() => { chosen.lead = follow })

/** 假的 Claude 命令行：按收到的话回一段事先写好的事件。 */
const cli = `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, cwd: process.cwd(), pid: process.pid, limit: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW }) + '\\n')
const out = row => process.stdout.write(JSON.stringify(row) + '\\n')
const logRow = row => fs.appendFileSync(project + '/' + session + '.jsonl', JSON.stringify(row) + '\\n')
const say = text => {
  const usage = { input_tokens: 1000, cache_read_input_tokens: 70000, cache_creation_input_tokens: 2000 }
  const row = { type: 'assistant', message: { role: 'assistant', model: 'x', usage, content: [{ type: 'text', text }] } }
  logRow(row); out(row)
}
let compacting = false
const pending = []
const compact = trigger => {
  if (fs.existsSync('直接拒绝')) return done()
  if (fs.existsSync('压缩前交回')) {
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
    out({ type: 'system', subtype: 'init' })
    if (fs.existsSync('交回时自动压缩')) {
      out({ type: 'system', subtype: 'status', status: 'compacting' })
      out({ type: 'system', subtype: 'status', status: null, compact_result: 'success' })
      out({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 150000, post_tokens: 20000 } })
    }
    say('【总结】先交回。')
    done()
  }
  compacting = true
  out({ type: 'system', subtype: 'status', status: 'compacting' })
  const finish = () => {
    if (fs.existsSync('等压缩')) return setTimeout(finish, 20)
    if (fs.existsSync('压缩时退出')) process.exit(3)
    const error = fs.existsSync('压缩错误') && fs.readFileSync('压缩错误', 'utf8')
    out({ type: 'system', subtype: 'status', status: null, compact_result: error ? 'failed' : 'success', compact_error: error })
    out({ type: 'system', subtype: 'init' })
    if (!error) {
      const boundary = { type: 'system', subtype: 'compact_boundary', timestamp: new Date().toISOString() }
      out({ ...boundary, compact_metadata: { trigger, pre_tokens: 73000, post_tokens: 13952 } })
      logRow({ ...boundary, compactMetadata: { trigger, preTokens: 73000, postTokens: 13952 } })
      const summary = { type: 'user', isCompactSummary: true, message: { content: '摘要' } }
      out(summary); logRow(summary)
    }
    if (trigger === 'auto') say('接着说')
    done()
    compacting = false
    while (pending.length && !compacting) receive(pending.shift())
  }
  finish()
}
const done = () => out({ type: 'result', subtype: 'success', is_error: false, result: '' })
const session = args.at(-1)
const project = process.env.FAKE_PROJECT
let buffer = ''
const receive = msg => {
  const text = msg.message.content[0].text
  const paused = fs.existsSync('暂停记录')
  if (!paused && text !== '/compact') {
    fs.mkdirSync(project, { recursive: true })
    fs.appendFileSync(project + '/' + session + '.jsonl', JSON.stringify({ ...msg, sessionId: session }) + '\\n')
  }
  if (paused) return
  if (text === '/compact') return compact('manual')
  out({ type: 'system', subtype: 'init' })
  if (text === '自动压缩') return compact('auto')
  if (text === '开工') { out({ type: 'assistant', message: { role: 'assistant', model: 'x', content: [{ type: 'tool_use', name: 'Bash', input: { description: '派给 Codex' } }] } })
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{}] }); say('【分工】先改。\\n- Codex：改快点'); say('已派出，等它交回。'); done() }
  else if (text === '交回') { out({ type: 'system', subtype: 'background_tasks_changed', tasks: [] }); say('【总结】全做完了。'); done() }
  else if (text === '两个问题') { say('【等你拍板】清空测试库吗？\\n- 同意'); say('【等你拍板】清空生产库吗？\\n- 同意'); done() }
  else if (text === '问我') { say('【等你拍板】用哪个？\\n- 甲\\n- 乙'); done() }
  else if (text === '额度') out({ type: 'result', subtype: 'success', is_error: true, result: 'You have hit your limit' })
  else if (text === '五小时') out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit · resets 12:10pm" })
  else if (text === '一周') out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your weekly limit · resets Dec 21, 1pm" })
  else if (text === '别处时区') out({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your 5-hour limit · resets 12:10pm (Mars/Base)" })
  else if (text === '上下文') out({ type: 'result', subtype: 'success', is_error: true, result: 'You have hit your context limit' })
  else if (text === '崩了') process.exit(3)
  else if (text === '一直干') {}
  else if (text === '启动后台脚本') {
    require('node:child_process').spawn(process.execPath, ['-e', \`
      const fs = require('node:fs')
      fs.writeFileSync('在跑', String(process.pid))
      setInterval(() => { if (fs.existsSync('交回')) { fs.writeFileSync('报告', '做完了'); process.exit(0) } }, 20)
      setTimeout(() => process.exit(1), 8000)
    \`], { stdio: 'ignore' })
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{}] }); done()
  }
  else if (text.startsWith('监控台刚重启')) done()
  else if (text.includes('，报告：')) { say('【总结】收到交回了。'); done() }
  else { out({ type: 'assistant', parent_tool_use_id: 'sub', message: { role: 'assistant', model: 'x', content: [{ type: 'text', text: '【汇报】子代理的话' }] } }); say('答：' + text); done() }
}
process.stdin.on('data', chunk => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buffer.slice(0, i))
    buffer = buffer.slice(i + 1)
    fs.appendFileSync(process.env.FAKE_INPUT, JSON.stringify(msg) + '\\n')
    if (compacting) pending.push(msg)
    else receive(msg)
  }
})
process.stdin.on('end', () => process.exit(0))
`

async function setup(projects?: DispatchProjectSource[]) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'groups-')))
  cleanups.push(() => rm(home, { recursive: true, force: true }))
  const dir = join(home, 'shop'), bin = join(home, 'claude'), log = join(home, 'calls.jsonl'), inputLog = join(home, 'inputs.jsonl'), store = join(home, 'store')
  await mkdir(dir)
  await writeFile(bin, cli)
  await chmod(bin, 0o755)
  const runs: DispatchRun[] = [], reports = new Map<string, string>(), disabled: string[] = [], notify = vi.fn<(key: string, name: string, message: GroupMessage) => void>(), stop = vi.fn(async (id: string) => { runs.find(run => run.id === id)!.state = 'stopped'; return 'stopped' as const })
  const state = vi.fn(async () => ({ at: 0, runs })), onAsks = vi.fn()
  const detail = vi.fn(async (id: string) => ({ run: runs.find(run => run.id === id)!, task: '', report: reports.get(id) ?? '给总指挥：改快了一半。\n\n细节' }))
  const previewImage = vi.fn((filePath: string) => `data:image/png;base64,${Buffer.from(filePath).toString('base64')}`)
  const openPath = vi.fn(async (_filePath: string) => '')
  const project = join(home, '.claude/projects/p')
  const available = vi.fn(async () => ({ state: { agent: 'claude' as const, available: true } as { agent: 'claude'; available: boolean; problem?: 'signed-out' }, binary: { path: bin, revision: '', directories: [] }, env: { PATH: process.env.PATH, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000', FAKE_LOG: log, FAKE_INPUT: inputLog, FAKE_PROJECT: project } as NodeJS.ProcessEnv }))
  const source = projects ?? [{ key: 'cg-1', name: '网店', chats: [{ dir, hidden: false }] }]
  const pick = { dir }
  const open = (now = Date.now, dispatch?: Dispatch, shutdownMs = 2_000, idleMs = 60) => {
    const groups = new Groups({ now, store, home, idleMs, lostMs: 200, shutdownMs, notify, previewImage, openPath, disabled: () => disabled, roles: async () => chosen, configurable: async () => true, projects: { read: async () => source }, cli: { available, root: async () => join(home, '.claude') },
      onAsks, dispatch: dispatch ?? { available: async () => true, state, stop, pickFolder: async () => pick.dir, detail } })
    cleanups.push(() => groups.shutdown())
    return groups
  }
  const said = async (groups: Groups, key = 'cg-1') => (await groups.chat(key))!.messages.map(message => [message.from, message.kind, message.text])
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { args: string[]; cwd: string; pid: number; limit?: string })
  const inputs = async () => (await readFile(inputLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { type: string; message: { role: string; content: ({ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } })[] } })
  const texts = async () => (await inputs()).map(row => (row.message.content[0] as { text: string }).text)
  const entry = async () => JSON.parse(await readFile(join(store, 'groups.json'), 'utf8'))['cg-1']
  const session = async () => (await entry()).session as string
  return { home, dir, store, project, pick, source, runs, reports, state, detail, onAsks, disabled, notify, stop, previewImage, openPath, available, open, said, calls, inputs, texts, entry, session }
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
  // 群自己那段 Claude 会话的编号带给界面，用来认出「另有对话」里哪个是群自己。
  expect((await groups.groups())!.groups[0]).toMatchObject({ busy: true, waiting: false, session })
  Object.assign(at.runs[0]!, { state: 'done', endedAt: Date.now() })
  // 后台那件活结束的通知里带着交回，Claude 接着收尾；汇报排在收尾前面。
  expect(await groups.say('cg-1', '交回')).toBe('ok')
  await until(async () => expect((await at.said(groups)).slice(2).filter(item => item[0] !== 'me')).toEqual([['codex', 'report', '改快了一半。'], ['claude', 'summary', '全做完了。']]))
  expect(at.notify.mock.calls.map(([key, name, message]) => [key, name, message.kind])).toEqual([['cg-1', '网店', 'summary']])
  expect(await at.texts()).toEqual(['开工', '交回'])
  // 没活了就收掉进程；再说话接着同一段对话。
  await until(() => expect(groups.count).toBe(0))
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
  await rm(join(at.project, first + '.jsonl'))
  const again = at.open()
  await again.resume()
  expect(await at.entry()).not.toHaveProperty('interrupted')
  expect(await at.texts()).toEqual(['问我'])
  expect(at.available).toHaveBeenCalledTimes(1)
  expect((await at.said(again)).map(item => item[1])).toEqual(['say', 'ask'])
  await again.say('cg-1', '甲')
  expect((await again.groups())!.groups[0]!.waiting).toBe(false)
  expect(await at.session()).not.toBe(first)
})

it('退出只结束 Claude，和它同一进程组的后台脚本能继续写完报告', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '启动后台脚本')
  const session = await at.session()
  at.runs.push(run('codex-worker/1', session))
  await until(async () => expect(await readFile(join(at.dir, '在跑'), 'utf8')).toMatch(/^\d+$/u))
  const parent = (await at.calls())[0]!.pid, worker = Number(await readFile(join(at.dir, '在跑'), 'utf8'))
  await groups.shutdown()
  expect(at.stop).not.toHaveBeenCalled()
  expect(await at.entry()).toMatchObject({ session, interrupted: { at: expect.any(Number) } })
  await until(() => expect(() => process.kill(parent, 0)).toThrow(/ESRCH/u))
  expect(() => process.kill(worker, 0)).not.toThrow()
  await writeFile(join(at.dir, '交回'), '')
  await until(async () => expect(await readFile(join(at.dir, '报告'), 'utf8')).toBe('做完了'))
})

const claude = (groups: Groups) => (groups as unknown as { live: Map<string, { child: ChildProcessWithoutNullStreams }> }).live.get('cg-1')!.child

it('中断记录保存失败时退出报错，Claude 仍存活，重试存好后才结束', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const child = claude(groups)
  await chmod(at.store, 0o500)
  try {
    await expect(groups.shutdown()).rejects.toThrow(/EACCES|EPERM/u)
    expect(child.killed).toBe(false)
    expect(() => process.kill(child.pid!, 0)).not.toThrow()
  } finally {
    await chmod(at.store, 0o700)
    await groups.shutdown()
  }
  expect(await at.entry()).toHaveProperty('interrupted')
  expect(child.killed).toBe(true)
})

it('第一句话已写入管道但没有会话日志，重启用原编号新开并补发原文和图片，群里不重复', async () => {
  const at = await setup(), groups = at.open()
  const marker = join(at.dir, '暂停记录')
  await writeFile(marker, '')
  const file = await groups.attach('cg-1', { name: '图.png', bytes: PNG_HEAD })
  if (typeof file === 'string') throw new Error('附件没存好')
  expect(await groups.say('cg-1', '照图修改', undefined, [file.id])).toBe('ok')
  await until(async () => expect(await at.inputs()).toHaveLength(1))
  const session = await at.session()
  await groups.shutdown()
  await rm(marker)
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.inputs()).length).toBeGreaterThan(1))
  expect((await at.calls())[1]!.args.slice(-2)).toEqual(['--session-id', session])
  const [original, ...next] = await at.inputs()
  expect(next.filter(row => JSON.stringify(row.message) === JSON.stringify(original!.message))).toHaveLength(1)
  expect((await at.said(again)).filter(([from]) => from === 'me')).toEqual([['me', 'say', '照图修改']])
  await until(async () => expect(await at.entry()).not.toHaveProperty('interrupted'))
})

it('补发仍未被记入会话就再次中断，原指令继续保留到确认接收', async () => {
  const at = await setup(), groups = at.open()
  const marker = join(at.dir, '暂停记录')
  await writeFile(marker, '')
  await groups.say('cg-1', '补回这句话')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await groups.shutdown()
  const again = at.open()
  await again.resume()
  await until(async () => expect(await at.calls()).toHaveLength(2))
  expect(JSON.stringify(await at.entry())).toContain('补回这句话')
  await again.shutdown()
  await rm(marker)
  const last = at.open()
  await last.resume()
  await until(async () => expect((await at.said(last)).at(-1)).toEqual(['claude', 'say', '答：补回这句话']))
  expect((await at.said(last)).filter(([from]) => from === 'me')).toHaveLength(1)
  await until(async () => expect(JSON.stringify(await at.entry())).not.toContain('补回这句话'))
})

it('连续输入只补发日志缺的那句，旧的同文消息不能代替新消息', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  const file = join(at.project, await at.session() + '.jsonl')
  await until(async () => expect(await readFile(file, 'utf8')).toContain('一直干'))
  const marker = join(at.dir, '暂停记录')
  await writeFile(marker, '')
  await groups.say('cg-1', '一直干')
  // 压缩摘要碰巧和待补发指令同文，也不能当回执。
  await appendFile(file, JSON.stringify({ type: 'user', isCompactSummary: true, message: { content: '一直干' } }) + '\n')
  await groups.shutdown()
  await rm(marker)
  const before = (await at.texts()).length
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.texts()).length).toBeGreaterThan(before))
  expect((await at.texts()).slice(before).filter(text => text === '一直干')).toHaveLength(1)
})

it('上一轮的结束事件不能把还没记入日志的补充指令当成已完成', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const marker = join(at.dir, '暂停记录')
  await writeFile(marker, '')
  await groups.say('cg-1', '再检查一遍')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  claude(groups).stdout.emit('data', '{"type":"result","subtype":"success","is_error":false}\n')
  await new Promise(resolve => setTimeout(resolve, 150))
  expect(groups.count).toBe(1)
  await groups.shutdown()
  await rm(marker)
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.texts()).slice(2)).toEqual(['再检查一遍']))
})

it('标准输入一直写不完也能限时退出，重启补回卡住的那句话', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const child = claude(groups)
  const write = vi.spyOn(child.stdin, 'write').mockImplementation(() => false)
  const sending = groups.say('cg-1', '第二句')
  await until(() => expect(write).toHaveBeenCalled())
  const deadline = setTimeout(() => child.kill(), 5000)
  try {
    await groups.shutdown()
    expect(child.signalCode).not.toBe('SIGTERM')
    await sending
    const again = at.open()
    await again.resume()
    await until(async () => expect(await at.texts()).toContain('第二句'))
    expect((await at.said(again)).filter(([from, , text]) => from === 'me' && text === '第二句')).toHaveLength(1)
  } finally { clearTimeout(deadline) }
})

it('只打断 Claude 自己的一轮也用原会话接上，做完后再开不重复说', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toEqual(['一直干']))
  const session = await at.session()
  await groups.shutdown()
  expect(await at.entry()).toMatchObject({ session, interrupted: { runs: [] } })
  const again = at.open()
  await again.resume()
  await until(() => expect(again.count).toBe(0))
  expect((await at.calls())[1]!.args.slice(-2)).toEqual(['--resume', session])
  expect((await at.texts()).filter(text => text === '一直干')).toHaveLength(1)
  expect(await at.said(again)).toEqual([['me', 'say', '一直干'], ['claude', 'say', '监控台重启了，接着干。']])
  expect(await at.entry()).not.toHaveProperty('interrupted')
  await again.shutdown()
  await at.open().resume()
  expect(at.available).toHaveBeenCalledTimes(2)
})

/** 用实际派活目录验证父子关系和历史筛选，只模拟进程表。 */
async function dispatchFixture() {
  const at = await setup()
  const start = 1_760_000_000
  let now = start * 1000
  const home = at.home, root = join(home, 'agent-tools/runs')
  await mkdir(join(home, 'bin'))
  await writeFile(join(home, 'bin/codex-worker'), '')
  await mkdir(root, { recursive: true })
  const processes = new Map<number, { startedAt: number; command: string }>()
  const dispatch = new Dispatch({ home, now: () => now, inspectProcesses: async () => processes })
  const open = () => at.open(() => now, dispatch)
  const groups = open()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const session = await at.session()
  const create = async (pid: number, title: string, script = 'codex-worker', parent = '') => {
    const id = script + '/20251009-100000-' + pid, dir = join(root, id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'dispatch.json'), JSON.stringify({ script, pid, session, startedAt: start, parent }))
    await writeFile(join(dir, 'task.md'), title)
    processes.set(pid, { startedAt: start * 1000, command: 'bash ' + join(home, 'bin', script === 'agy-ask-plan' ? 'agy-ask' : script) })
    const finish = async (code = 0, report = '给总指挥：交回了。') => {
      await writeFile(join(dir, 'report.md'), report)
      await writeFile(join(dir, 'exit'), code + ' ' + (start + 5))
      processes.delete(pid)
    }
    return { id, dir, finish }
  }
  return { at, groups, open, create, dispatch, advance: (ms: number) => { now += ms } }
}

it.each(['关机期间', '恢复后', '恢复后休眠三天'])('%s转派只由实际执行的子任务汇报并通知一次，不再等父任务', async when => {
  const { at, groups, open, create, advance } = await dispatchFixture()
  const parent = await create(1, '选方案', 'agy-ask-plan')
  // 假进程启动慢时，定时检查可能先读到空列表。让模拟时间越过这次缓存。
  advance(2000)
  expect((await groups.chat('cg-1'))!.runs[0]?.id).toBe(parent.id)
  await groups.shutdown()
  const again = open()
  if (when !== '关机期间') {
    await again.resume()
    await until(async () => expect((await at.texts()).at(-1)).toContain('Antigravity'))
  }
  const child = await create(2, '选方案', 'codex-worker', join(parent.dir, 'codex'))
  await child.finish()
  await parent.finish()
  advance(when === '恢复后休眠三天' ? 3 * 86400000 : 6000)
  if (when === '关机期间') await again.resume()
  const reports = (await again.chat('cg-1'))!.messages.filter(m => m.run)
  expect(reports.map(m => [m.from, m.run])).toEqual([['codex', child.id]])
  await until(async () => expect((await at.texts()).at(-1)).toContain('Codex「选方案」做完了'))
  expect((await at.texts()).at(-1)).not.toContain('Antigravity')
  await until(() => expect(again.count).toBe(0))
  advance(2000)
  await again.chat('cg-1')
  expect((await at.texts()).join('').match(/交回了。/gu)).toHaveLength(1)
})

it('退出重查两次检查之间刚派的活，记下编号', async () => {
  const { at, groups, create } = await dispatchFixture()
  expect((await groups.chat('cg-1'))!.runs).toEqual([])
  const task = await create(2, '刚派出去')
  await groups.shutdown()
  expect((await at.entry()).interrupted.runs).toEqual([task.id])
})

it('两次检查之间派出又交回的短任务，退出晚一秒、三天后重启也不会漏报', async () => {
  const { at, groups, open, create, advance } = await dispatchFixture()
  await groups.chat('cg-1')
  const task = await create(2, '很快交回')
  await task.finish()
  advance(6000)
  await groups.shutdown()
  advance(3 * 86400000)
  const again = open()
  await again.resume()
  await until(async () => expect((await at.texts()).at(-1)).toContain('监控台刚重启'))
  expect((await at.texts()).at(-1)).toContain('Codex「很快交回」做完了')
  expect((await again.chat('cg-1'))!.messages.filter(m => m.run).map(m => m.run)).toEqual([task.id])
})

it('退出后才登记的活，隔三天启动仍按会话和中断时间找回，日常列表不扩大', async () => {
  const { at, groups, open, create, dispatch, advance } = await dispatchFixture()
  await groups.shutdown()
  const task = await create(2, '来不及登记')
  await task.finish()
  advance(3 * 86400000)
  expect((await dispatch.state())!.runs).toEqual([])
  const again = open()
  await again.resume()
  await until(async () => expect((await at.texts()).at(-1)).toContain('监控台刚重启'))
  expect((await at.texts()).at(-1)).toContain('Codex「来不及登记」做完了')
  expect((await again.chat('cg-1'))!.messages.filter(m => m.run).map(m => m.run)).toEqual([task.id])
})

it('旧任务已经报过中断，重启不把它当作在跑，也不再通知出错', async () => {
  let now = Date.now()
  const at = await setup(), groups = at.open(() => now)
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const lost = run('codex-worker/1', await at.session(), { state: 'lost', title: '已断的旧活' })
  at.runs.push(lost)
  await groups.chat('cg-1')
  now += 2000
  expect((await at.said(groups)).at(-1)![1]).toBe('failed')
  await groups.shutdown()
  const again = at.open(() => now)
  await again.resume()
  await until(async () => expect((await at.texts()).at(-1)).toContain('监控台刚重启'))
  expect((await at.texts()).at(-1)).not.toContain(lost.title)
  now += 2000
  await again.chat('cg-1')
  await until(() => expect(again.count).toBe(0))
  expect((await at.texts()).join('')).not.toContain(lost.title)
  Object.assign(lost, { state: 'done', endedAt: now += 2000 })
  expect((await at.said(again)).filter(([from]) => from === 'codex').map(([, kind]) => kind)).toEqual(['failed', 'report'])
})

it('未登录后手动接着干会接管待交回任务，做完再开不重复恢复', async () => {
  let now = Date.now()
  const at = await setup(), groups = at.open(() => now)
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const task = run('codex-worker/1', await at.session())
  at.runs.push(task)
  await groups.shutdown()
  at.available.mockResolvedValueOnce({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
  const again = at.open(() => now)
  await again.resume()
  expect(await at.entry()).toHaveProperty('interrupted')
  expect(await again.say('cg-1', '手动继续')).toBe('ok')
  expect(await at.entry()).not.toHaveProperty('interrupted')
  await until(async () => expect((await at.texts()).at(-1)).toContain('手动继续'))
  Object.assign(task, { state: 'done', endedAt: now += 2000 })
  // 从当天清单消失，详情仍能查到。
  at.state.mockResolvedValueOnce({ at: now, runs: [] })
  await again.chat('cg-1')
  await until(async () => expect((await at.texts()).at(-1)).toContain('Codex「改查询」做完了'))
  await until(() => expect(again.count).toBe(0))
  await again.shutdown()
  await at.open().resume()
  expect(await at.calls()).toHaveLength(2)
  expect((await at.texts()).join('')).not.toContain('监控台刚重启')
})

it('关着时审查发现问题，未登录只报审查结论，不宣称正在修', async () => {
  const { at, groups, open, create, advance } = await dispatchFixture()
  const review = await create(3, '审查', 'codex-review')
  await groups.shutdown()
  await review.finish(2, '## 挡上线\n1. 问题\n\n挡上线：1\n')
  advance(6000)
  at.available.mockResolvedValueOnce({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
  const again = open()
  await again.resume()
  expect((await at.said(again)).at(-1)).toEqual(['codex', 'report', '代码审查发现 1 处要改的问题。'])
})

it('恢复通知和后来交回的审查都带结论、数量和拍板要求', async () => {
  let now = Date.now()
  const at = await setup(), groups = at.open(() => now)
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await groups.shutdown()
  const session = await at.session()
  const first = run('codex-review/1', session, { role: 'review', state: 'done', exitCode: 2 })
  const last = run('codex-review/2', session, { role: 'review' })
  at.runs.push(first, last)
  at.reports.set(first.id, '## 挡上线\n\n挡上线：3\n')
  at.reports.set(last.id, '## 挡上线\n\n挡上线：1\n')
  const again = at.open(() => now)
  await again.resume()
  await until(async () => expect((await at.texts()).at(-1)).toContain('监控台刚重启'))
  expect((await at.texts()).at(-1)).toContain('发现 3 处要改的问题')
  Object.assign(last, { state: 'done', exitCode: 3, endedAt: now += 2000 })
  await again.chat('cg-1')
  await until(async () => expect((await at.texts()).at(-1)).toContain('还剩 1 处问题，要你拍板'))
})

it('重启后分清还在跑和关着时交回的活，等原来的活结束只补通知一次，新派的不补', async () => {
  let now = Date.now()
  const at = await setup(), groups = at.open(() => now)
  await groups.say('cg-1', '开工')
  await until(async () => expect((await at.said(groups)).at(-1)![1]).toBe('plan'))
  const session = await at.session()
  const codex = run('codex-worker/1', session), agy = run('agy-worker/2', session, { agent: 'antigravity', title: '检查页面' })
  at.runs.push(codex, agy, run('agy-worker/3', '别人', { title: '别群的活' }),
    run('codex-worker/4', session, { title: '旧任务', state: 'done', endedAt: now - 1000 }))
  now += 2000
  expect((await groups.chat('cg-1'))!.claude).toBeUndefined()
  await groups.shutdown()
  expect(at.stop).not.toHaveBeenCalled()
  expect([codex.state, agy.state]).toEqual(['running', 'running'])
  expect((await at.entry()).interrupted.runs).toEqual([codex.id, agy.id])
  Object.assign(agy, { state: 'done', endedAt: now += 1000 })
  now += 1000
  const again = at.open(() => now)
  await again.resume()
  await until(async () => expect(await at.texts()).toHaveLength(2))
  expect((await at.calls())[1]!.args.slice(-2)).toEqual(['--resume', session])
  const prompt = (await at.texts())[1]!
  expect(prompt).toContain('监控台刚重启，你上一轮被打断了')
  expect(prompt).toContain('还在跑的活：Codex「改查询」')
  expect(prompt).toContain('重启期间已结束的活：Antigravity「检查页面」做完了，报告：给总指挥：改快了一半。')
  expect(prompt).toContain('请接着做完原来的事，不要重复派已经在跑的活')
  expect(prompt).not.toMatch(/细节|旧任务|别群的活/u)
  expect((await at.said(again)).slice(-2)).toEqual([['antigravity', 'report', '改快了一半。'], ['claude', 'say', '监控台重启了，接着干。']])
  expect(await at.entry()).not.toHaveProperty('interrupted')
  // 等过空闲回收时间，期间不打开群，也能收到定时检查补的通知。
  await new Promise(resolve => setTimeout(resolve, 150))
  expect(again.count).toBe(1)
  Object.assign(codex, { state: 'done', endedAt: now += 2000 })
  await until(async () => expect((await at.texts())[2]).toBe('Codex「改查询」做完了，报告：给总指挥：改快了一半。'))
  await until(async () => expect((await at.said(again)).slice(-2)).toEqual([['codex', 'report', '改快了一半。'], ['claude', 'summary', '收到交回了。']]))
  at.runs.push(run('codex-worker/5', session, { title: '新任务', state: 'done', endedAt: now += 2000 }))
  expect((await again.chat('cg-1'))!.messages.filter(m => m.from === 'me')).toHaveLength(1)
  await again.shutdown()
  expect(await at.texts()).toHaveLength(3)
  expect(await at.calls()).toHaveLength(2)
})

it('刚派出就退出，同一秒交回的新活和超出一天列表的活都补上，已报过的不重报', async () => {
  const second = 1_800_000_000_000
  let now = second - 2000
  const at = await setup(), groups = at.open(() => now)
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const session = await at.session()
  const old = run('codex-worker/1', session, { state: 'done', endedAt: second, title: '已报过' })
  const long = run('codex-worker/2', session, { title: '隔天才看' })
  at.runs.push(old, long)
  // 子进程启动慢时定时检查可能已读到空清单。让这次检查越过复用期，确认旧活确实已报。
  now = second + 700
  expect((await groups.chat('cg-1'))!.messages.some(message => message.run === old.id)).toBe(true)
  await groups.shutdown()
  Object.assign(long, { state: 'done', endedAt: second + 5000 })
  const fast = run('codex-worker/3', session, { state: 'done', endedAt: second, title: '刚派的' })
  at.runs.push(fast)
  at.state.mockResolvedValueOnce({ at: second + 86_400_000, runs: [old, fast] })
  const again = at.open(() => second + 86_400_000)
  await again.resume()
  await until(() => expect(again.count).toBe(0))
  const prompt = (await at.texts()).at(-1)!
  expect(prompt).toContain('「刚派的」做完了')
  expect(prompt).toContain('「隔天才看」做完了')
  expect(prompt).not.toContain('已报过')
  expect((await again.chat('cg-1'))!.messages.filter(m => m.kind === 'report')).toHaveLength(3)
})

it('等待交回时再次重启仍接着等，出错通知一次，手动都停下不再续', async () => {
  let now = Date.now()
  const at = await setup(), groups = at.open(() => now)
  await groups.say('cg-1', '开工')
  await until(async () => expect((await at.said(groups)).at(-1)![1]).toBe('plan'))
  const session = await at.session()
  at.runs.push(run('agy-worker/1', session, { agent: 'antigravity', title: '画图' }), run('codex-worker/2', session))
  await groups.shutdown()
  const again = at.open(() => now)
  await again.resume()
  await until(async () => expect((await again.chat('cg-1'))!.claude).toBeUndefined())
  await again.shutdown()
  const third = at.open(() => now)
  await third.resume()
  await until(async () => expect(await at.texts()).toHaveLength(3))
  Object.assign(at.runs[0]!, { state: 'failed', endedAt: now += 2000 })
  await third.chat('cg-1')
  await until(async () => expect((await at.texts())[3]).toContain('Antigravity「画图」出错了，报告：'))
  await third.halt('cg-1')
  expect(at.stop).toHaveBeenCalledExactlyOnceWith('codex-worker/2')
  await third.shutdown()
  await at.open().resume()
  expect(await at.texts()).toHaveLength(4)
  expect(at.available).toHaveBeenCalledTimes(3)
})

it('额度用完、中途断掉都说清楚；连着说的两句只开一个进程', async () => {
  const at = await setup(), groups = at.open()
  await Promise.all([groups.say('cg-1', '一'), groups.say('cg-1', '额度')])
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toContain('额度用完了'))
  expect(await at.calls()).toHaveLength(1)
  await groups.say('cg-1', '五小时')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 的额度用完了，12:10 重置，到时再说一句就接着干。']))
  await groups.say('cg-1', '一周')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 的额度用完了，12月21日 13:00 重置，到时再说一句就接着干。']))
  await groups.say('cg-1', '别处时区')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 的额度用完了。等额度重置后再说一句就接着干。']))
  await groups.say('cg-1', '上下文')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 出错停下了，已经改的文件留着。再说一句就接着干。']))
  await groups.say('cg-1', '崩了')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 出错停下了，已经改的文件留着。再说一句就接着干。']))
})

it('都停下查询派活出错也停掉 Claude，报告失败后还能再发话', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const child = claude(groups)
  at.state.mockRejectedValueOnce(new Error('ps 超时'))
  try {
    expect(await groups.halt('cg-1')).toBe(false)
    expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/u)
    expect((await at.said(groups)).at(-1)?.[1]).toBe('failed')
    expect(await groups.say('cg-1', '继续')).toBe('ok')
  } finally { if (!child.signalCode && child.exitCode === null) child.kill() }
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

it('侧栏、群清单、看板和聊天共用一轮派活扫描，入口移除后立即隐藏', async () => {
  const at = await setup()
  const worker = join(at.home, 'bin/codex-worker')
  await mkdir(join(at.home, 'bin'))
  await mkdir(join(at.home, 'agent-tools/runs'), { recursive: true })
  await writeFile(worker, '')
  let now = 1_000_000
  const dispatch = new Dispatch({ home: at.home })
  const state = vi.spyOn(dispatch, 'state')
  const groups = at.open(() => now, dispatch)
  const [sidebar, list, chat, board] = await Promise.all([groups.groups(), groups.groups(), groups.chat('cg-1'), groups.board()])
  expect(board).toEqual({ at: now, items: [] })
  expect(sidebar?.groups).toHaveLength(1)
  expect(list).toEqual(sidebar)
  expect(chat?.key).toBe('cg-1')
  expect(state).toHaveBeenCalledTimes(1)
  await rm(worker)
  expect(await groups.groups()).toBeNull()
  expect(await groups.board()).toBeNull()
  expect(state).toHaveBeenCalledTimes(1)
  await writeFile(worker, '')
  now += 2000
  expect((await groups.groups())?.groups).toHaveLength(1)
  expect(state).toHaveBeenCalledTimes(2)
  at.disabled.push('claude')
  expect(await groups.board()).toBeNull()
})

it('群外派活认最具体的目录、同仓库外置工作树、桌面登记目录；找不到或归属冲突不猜', async () => {
  const at = await setup()
  let now = Date.now()
  const tree = join(at.home, '别处'), other = join(at.home, '仓库乙'), extra = join(at.home, '桌面登记')
  const shared = join(at.home, '共用')
  const chat = (dir: string) => ({ dir, hidden: false })
  at.source[0]!.chats.push(chat(extra), chat(shared))
  at.source.push({ key: 'cg-2', name: '乙', chats: [chat(other), chat(shared), chat(tree)] })
  await mkdir(join(at.dir, '.git/worktrees/one'), { recursive: true })
  await writeFile(join(at.dir, '.git/worktrees/one/commondir'), '../..\n')
  await mkdir(join(other, '.git'), { recursive: true })
  await mkdir(join(tree, 'src'), { recursive: true })
  await writeFile(join(tree, '.git'), 'gitdir: ../shop/.git/worktrees/one\n')
  const groups = at.open(() => now)
  for (const [id, dir] of Object.entries({
    根目录: at.dir, 内部: join(at.dir, 'src'), 外置: join(tree, 'src'), 登记: join(extra, '子目录'),
    删掉: at.dir + '-wt/旧工作树', 相似: at.dir + '-old', 未知: '', 冲突: shared, 不同项目: other,
  })) at.runs.push(run(id, '桌面', { dir }))
  const ids = async (key: string) => (await groups.chat(key))!.outside.map(item => item.id)
  expect(await ids('cg-1')).toEqual(['根目录', '内部', '外置', '登记', '删掉'])
  expect(await ids('cg-2')).toEqual(['不同项目'])
  at.source[1]!.chats.push(chat(at.dir + '-old'))
  expect(await ids('cg-2')).toEqual(['相似', '不同项目'])
  expect(at.state).toHaveBeenCalledTimes(1)
  now += 2000
  expect(await ids('cg-1')).toContain('外置')
  await writeFile(join(at.dir, '.git/worktrees/one/commondir'), join(other, '.git'))
  now += 2000
  expect(await ids('cg-2')).toContain('外置')
  await writeFile(join(at.dir, '.git/worktrees/one/commondir'), '../..\n')
  await writeFile(join(tree, '.git'), 'gitdir: ' + join(other, '.git/worktrees/two'))
  now += 2000
  expect(await ids('cg-2')).toEqual(['外置', '相似', '不同项目'])
})

it('项目总目录也有群时，已登记的子项目和它放在外面的工作树不会被总目录收走', async () => {
  const at = await setup()
  const repo = join(at.home, '另一个仓库'), tree = join(at.home, '外置')
  at.source.unshift({ key: '总目录', name: '全部', chats: [{ dir: at.home, hidden: false }] })
  at.source[1]!.chats.push({ dir: repo, hidden: false })
  await mkdir(join(repo, '.git'), { recursive: true })
  await mkdir(tree)
  await writeFile(join(tree, '.git'), 'gitdir: ' + join(repo, '.git/worktrees/外置'))
  for (const dir of [repo, tree, repo + '-wt/已删', join(at.dir, '子目录'), at.home]) at.runs.push(run(dir, '', { dir }))
  const groups = at.open()
  expect((await groups.chat('cg-1'))!.outside.map(item => item.dir)).toEqual(at.runs.slice(0, 4).map(item => item.dir))
  expect((await groups.chat('总目录'))!.outside.map(item => item.dir)).toEqual([at.home])
})

it('群外只列还在跑和本地今天结束的，按开工倒序、只带最近六步；群自己派的仍归原会话', async () => {
  const at = await setup(), dir = at.dir, midnight = new Date(2026, 11, 18).getTime()
  await mkdir(at.store)
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { dir, session: '群里' } }))
  const steps = Array.from({ length: 9 }, (_, i) => ({ kind: 'say' as const, text: String(i), at: midnight + i }))
  at.runs.push(
    run('自己', '群里', { dir: join(at.home, '已移除'), steps }),
    run('昨天开始', '', { dir, startedAt: midnight - 200, steps }),
    run('昨天结束', '桌面', { dir, state: 'stopped', startedAt: midnight - 100, endedAt: midnight - 1 }),
    run('跨夜', '桌面', { dir, state: 'failed', startedAt: midnight - 300, endedAt: midnight }),
    run('刚做完', '', { dir, state: 'done', startedAt: midnight + 1, endedAt: midnight + 2 }),
    run('中断', '', { dir, state: 'lost', startedAt: midnight - 50, lastAt: midnight + 3 }),
  )
  const groups = at.open(() => midnight + 100)
  const chat = (await groups.chat('cg-1'))!
  expect(chat.runs.map(r => r.id)).toEqual(['自己'])
  expect(chat.outside.map(r => r.id)).toEqual(['刚做完', '中断', '昨天开始', '跨夜'])
  expect(chat.outside[2]!.steps).toEqual(steps.slice(-6))
  expect(chat.runs[0]!.steps).toEqual(steps.slice(-6))
  expect(chat.messages).toEqual([])
  expect(at.notify).not.toHaveBeenCalled()
})

it('看板按类别、时间排序，跨群保留未答题、未解决的阻碍和在跑的活，只列今天的交付', async () => {
  const at = await setup(), dir = at.dir, other = join(at.home, '仓库乙')
  at.source.push({ key: 'cg-2', name: '乙', chats: [{ dir: other, hidden: false }] })
  const start = new Date(2026, 11, 18).getTime()
  let now = start + 10000
  await mkdir(at.store)
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { dir, session: '群里' } }))
  const write = (key: string, messages: GroupMessage[]) => writeFile(join(at.store, createHash('sha256').update(key).digest('hex').slice(0, 24) + '.jsonl'), messages.map(m => JSON.stringify(m) + '\n').join(''))
  await write('cg-1', [
    { id: '旧总结', from: 'claude', kind: 'summary', at: start - 1, text: '昨天做完了。' },
    { id: '旧失败', from: 'claude', kind: 'failed', at: start, text: '先前出错了。' },
    { id: '甲题', from: 'claude', kind: 'ask', at: start + 1, text: '要上线吗？我建议先等等。', options: ['等等', '上线'] },
    { id: '收尾', from: 'claude', kind: 'summary', at: start + 10, text: '改好了。已经验过了。' },
  ])
  await write('cg-2', [
    { id: '乙题', from: 'codex', kind: 'ask', at: start + 2, text: '还要再改吗？' },
    { id: '失败', from: 'claude', kind: 'failed', at: start + 3, text: '额度用完了。' },
    { id: '另一家', from: 'codex', kind: 'report', at: start + 4, text: '检查完了。' },
  ])
  const task = (id: string, state: DispatchRun['state'], n: number, more: Partial<DispatchRun> = {}) =>
    run(id, '桌面', { title: id, dir, state, startedAt: start + n - 1, lastAt: start + n, ...more })
  at.runs.push(task('已补救', 'failed', -2), task('重做', 'done', 6, { title: '已补救', session: '群里' }),
    task('还没解决', 'failed', 9), task('别的群同名', 'done', 11, { title: '还没解决', dir: other }),
    task('又失败', 'done', -1), task('停下', 'stopped', 7, { title: '又失败' }), task('断了', 'lost', -3),
    task('审查', 'done', 13, { role: 'review' }), task('审出问题', 'done', 17, { role: 'review', exitCode: 2 }),
    task('群里两轮没过', 'done', 18, { role: 'review', exitCode: 3, session: '群里' }), task('群外两轮没过', 'done', 8, { role: 'review', exitCode: 3 }), task('检查资料', 'running', 14, { session: '群里' }),
    task('整理文案', 'running', 15, { agent: 'antigravity', dir: other }), task('归属不明', 'running', 16, { dir: '' }))
  at.reports.set('别的群同名', '给总指挥：**页面快了两倍。**后面还有细节。\n\nsrc/main/main.ts')
  const groups = at.open(() => now)
  const all = (await groups.board())!.items, items = all.slice(1)
  // 群里派的审查两轮没过，已经发成一条拍板，不再重复列为阻碍。
  expect(all[0]).toMatchObject({ kind: 'ask', from: 'codex', options: ['继续修再审一轮', '按现在的上线'] })
  expect(items.map(item => [item.kind, item.source.id])).toEqual([
    ['ask', '乙题'], ['ask', '甲题'], ['blocked', '还没解决'], ['blocked', '群外两轮没过'], ['blocked', '停下'], ['blocked', '失败'], ['blocked', '断了'],
    ['running', '整理文案'], ['running', '检查资料'], ['done', '别的群同名'], ['done', '收尾'], ['done', '重做'],
  ])
  expect(items[1]).toMatchObject({ id: 'ask:甲题', project: 'cg-1', projectName: '网店', text: '要上线吗？我建议先等等。', options: ['等等', '上线'], source: { type: 'message', id: '甲题' } })
  expect(items[2]).toMatchObject({ outside: true, text: '「还没解决」出错停下了。' })
  expect(items[7]).toMatchObject({ id: 'run:整理文案', project: 'cg-2', from: 'antigravity', outside: true, source: { type: 'run', id: '整理文案' } })
  expect(items[8]).not.toHaveProperty('outside')
  expect(items.slice(-3).map(item => item.text)).toEqual(['页面快了两倍。', '改好了。', '改快了一半。'])
  expect((await groups.board())!.items).toEqual(all)
  expect(at.state).toHaveBeenCalledTimes(1)
  expect(at.detail).toHaveBeenCalledTimes(3)
  now += 2000
  at.runs.push(task('终于做完', 'done', 19, { title: '还没解决' }))
  at.reports.set('终于做完', '')
  const again = (await groups.board())!.items
  expect(again.some(item => item.id === 'run:还没解决')).toBe(false)
  expect(again.find(item => item.id === 'run:终于做完')?.text).toBe('「还没解决」做完了。')
  expect(at.detail).toHaveBeenCalledTimes(4)
  now += 86_400_000
  expect((await groups.board())!.items.some(item => item.kind === 'done')).toBe(false)
})

it('群里 Claude 正在干的回合能从看板回到群消息，停下后退出正在推进', async () => {
  const at = await setup(), groups = at.open()
  expect(await groups.say('cg-1', '一直干')).toBe('ok')
  const chat = (await groups.chat('cg-1'))!
  const items = (await groups.board())!.items
  expect(items).toMatchObject([{ from: 'claude', kind: 'running', at: chat.claude!.startedAt, source: { type: 'message', id: chat.messages[0]!.id } }])
  expect((await groups.board())!.items[0]!.id).toEqual(items[0]!.id)
  expect(await groups.halt('cg-1')).toBe(true)
  expect((await groups.board())!.items).toEqual([])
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
  expect(at.onAsks.mock.lastCall![0].map((item: { text: string }) => item.text)).toEqual(['清空测试库吗？', '清空生产库吗？'])
  expect(await groups.say('cg-1', '同意', first!.id)).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：你问的这一条：\n清空测试库吗？\n\n我选：同意'))
  expect((await at.said(groups)).filter(item => item[0] === 'me').at(-1)![2]).toBe('同意')
  expect(at.onAsks.mock.lastCall![0]).toMatchObject([{ source: { id: second!.id } }])
  expect((await groups.board())!.items.filter(item => item.kind === 'ask')).toMatchObject([{ source: { id: second!.id } }])
  expect((await groups.groups())!.groups[0]!.waiting).toBe(true)
  expect(await groups.say('cg-1', '同意', first!.id)).toBe('failed')
  expect(await groups.say('cg-1', '同意', second!.id)).toBe('ok')
  expect(at.onAsks.mock.lastCall![0]).toEqual([])
  expect((await groups.board())!.items.some(item => item.kind === 'ask')).toBe(false)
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

it('话刚说出去、进程还没开起来时也算在干活', async () => {
  const at = await setup(), groups = at.open(), ready = await at.available(), gate = Promise.withResolvers<typeof ready>()
  at.available.mockReturnValueOnce(gate.promise)
  const saying = groups.say('cg-1', '问我')
  expect(groups.count).toBe(1)
  gate.resolve(ready)
  expect(await saying).toBe('ok')
  await until(() => expect(groups.count).toBe(0))
})

it('刚说完就退出、Claude 还在检查登录时，这句话照样送到并记下，重开能接回', async () => {
  // 用正式的退出等待时长。
  const at = await setup(), groups = at.open(Date.now, undefined, SHUTDOWN_WAIT_MS), ready = await at.available(), gate = Promise.withResolvers<typeof ready>()
  at.available.mockReturnValueOnce(gate.promise)
  const saying = groups.say('cg-1', '一直干')
  // 登录检查最长要 5 秒，这里拖 2.5 秒才通过。
  const slow = setTimeout(() => gate.resolve(ready), 2_500)
  onTestFinished(() => clearTimeout(slow))
  await until(() => expect(at.available).toHaveBeenCalledTimes(2))
  await groups.shutdown()
  // 登录检查最长 5 秒，退出等待必须比它长。
  expect(SHUTDOWN_WAIT_MS).toBeGreaterThan(5_000)
  expect(await saying).toBe('ok')
  expect(await at.entry()).toHaveProperty('interrupted')
  const again = at.open()
  expect((await at.said(again)).some(([from, , text]) => from === 'me' && text === '一直干')).toBe(true)
}, 15_000)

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

const PNG_HEAD = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])
const JPEG_HEAD = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
const GIF_HEAD = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary')
const WEBP_HEAD = Buffer.from('RIFF\x10\x00\x00\x00WEBPVP8 ', 'binary')

it('附件拷存、权限、文件名清洗、魔数与 5 MB 判定、预览缩图与系统打开，重启后仍能反查', async () => {
  const at = await setup(), groups = at.open()
  const hash = createHash('sha256').update('cg-1').digest('hex').slice(0, 24)
  const localPng = join(at.home, '报错.png')
  const fakePng = join(at.home, '假图片.png')
  const hugePng = join(at.home, '大图.png')
  await writeFile(localPng, PNG_HEAD)
  await writeFile(fakePng, '其实不是图片')
  const overFiveMb = Buffer.alloc(5 * 1024 * 1024 + 1)
  PNG_HEAD.copyWithin(0, 0)
  Buffer.from(PNG_HEAD).copy(overFiveMb, 0)
  await writeFile(hugePng, overFiveMb)

  const png = await groups.attach('cg-1', { path: localPng })
  const jpeg = await groups.attach('cg-1', { name: '../dir\\图\x07\n片.jpg', bytes: JPEG_HEAD })
  const gif = await groups.attach('cg-1', { name: 'anim.bin', bytes: new Uint8Array(GIF_HEAD) })
  const webp = await groups.attach('cg-1', { name: 'pic.webp', bytes: new Uint8Array(WEBP_HEAD) })
  const fake = await groups.attach('cg-1', { path: fakePng })
  const huge = await groups.attach('cg-1', { path: hugePng })

  expect(png).toMatchObject({ name: '报错.png', kind: 'image', size: PNG_HEAD.length })
  expect(jpeg).toMatchObject({ name: '..dir图片.jpg', kind: 'image', size: JPEG_HEAD.length })
  expect(gif).toMatchObject({ name: 'anim.bin', kind: 'image', size: GIF_HEAD.length })
  expect(webp).toMatchObject({ name: 'pic.webp', kind: 'image', size: WEBP_HEAD.length })
  expect(fake).toMatchObject({ name: '假图片.png', kind: 'file' })
  expect(huge).toMatchObject({ name: '大图.png', kind: 'file', size: overFiveMb.length })
  if (typeof png === 'string' || typeof jpeg === 'string' || typeof fake === 'string' || typeof huge === 'string') throw new Error('expected GroupFile')

  const storedDir = join(at.store, 'files', hash, png.id)
  const storedPath = join(storedDir, '报错.png')
  expect((await stat(storedDir)).mode & 0o777).toBe(0o700)
  expect((await stat(storedPath)).mode & 0o777).toBe(0o600)
  expect(await readFile(storedPath)).toEqual(Buffer.from(PNG_HEAD))

  // preview 只对 image 返回 data: 地址；openFile 对两类都调用 openPath。
  expect(await groups.preview(png.id)).toMatch(/^data:/u)
  expect(at.previewImage).toHaveBeenCalledWith(storedPath)
  expect(await groups.preview(fake.id)).toBeNull()
  expect(await groups.preview(huge.id)).toBeNull()
  expect(await groups.openFile(png.id)).toBe(true)
  expect(await groups.openFile(fake.id)).toBe(true)
  expect(at.openPath).toHaveBeenCalledWith(storedPath)
  at.openPath.mockResolvedValueOnce('打不开')
  expect(await groups.openFile(png.id)).toBe(false)

  // 用户自己的 .tmp 文件照常找回；写到一半留下的临时文件不当附件。
  const own = await groups.attach('cg-1', { name: 'example.tmp', bytes: new Uint8Array([1, 2, 3]) })
  if (typeof own === 'string') throw new Error('expected GroupFile')
  await writeFile(join(storedDir, '报错.png.0123456789ab.tmp'), 'half')

  // 重启后不依赖内存缓存也能反查附件。
  await groups.shutdown()
  const again = at.open()
  at.openPath.mockClear()
  expect(await again.openFile(own.id)).toBe(true)
  expect(at.openPath).toHaveBeenLastCalledWith(join(at.store, 'files', hash, own.id, 'example.tmp'))
  expect(await again.openFile(png.id)).toBe(true)
  expect(at.openPath).toHaveBeenLastCalledWith(storedPath)
  expect(await again.preview(jpeg.id)).toMatch(/^data:/u)
  expect(await again.preview(fake.id)).toBeNull()
  expect(await again.openFile(fake.id)).toBe(true)

  // nativeImage 长边超过 480 才缩，横图按宽、竖图按高、小图原样、空图回 null。
  const resize = vi.fn(() => ({ toDataURL: () => 'data:image/png;base64,resized' }))
  expect(renderPreviewImage({ createFromPath: () => ({ isEmpty: () => false, getSize: () => ({ width: 960, height: 480 }), resize, toDataURL: () => 'data:image/png;base64,raw' }) }, '/a.png')).toBe('data:image/png;base64,resized')
  expect(resize).toHaveBeenLastCalledWith({ width: 480 })
  expect(renderPreviewImage({ createFromPath: () => ({ isEmpty: () => false, getSize: () => ({ width: 300, height: 900 }), resize, toDataURL: () => 'data:image/png;base64,raw' }) }, '/b.png')).toBe('data:image/png;base64,resized')
  expect(resize).toHaveBeenLastCalledWith({ height: 480 })
  resize.mockClear()
  expect(renderPreviewImage({ createFromPath: () => ({ isEmpty: () => false, getSize: () => ({ width: 480, height: 320 }), resize, toDataURL: () => 'data:image/png;base64,raw' }) }, '/c.png')).toBe('data:image/png;base64,raw')
  expect(resize).not.toHaveBeenCalled()
  expect(renderPreviewImage({ createFromPath: () => ({ isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), resize, toDataURL: () => '' }) }, '/empty.png')).toBeNull()
})

it('超大附件与非法来源被拒绝，乱 id 和跨群 id 在预览、打开、发送时都被拒绝', async () => {
  const at = await setup([
    { key: 'cg-1', name: '甲', chats: [{ dir: join(tmpdir(), 'a'), hidden: false }] },
    { key: 'cg-2', name: '乙', chats: [{ dir: join(tmpdir(), 'b'), hidden: false }] },
  ])
  at.source[0]!.chats[0]!.dir = at.dir
  at.source[1]!.chats[0]!.dir = at.dir
  const groups = at.open()

  const tooBigLocal = join(at.home, 'too-big.bin')
  await writeFile(tooBigLocal, Buffer.alloc(maxGroupFileBytes + 1))
  expect(await groups.attach('cg-1', { path: tooBigLocal })).toBe('too-big')
  expect(await groups.attach('cg-1', { name: 'big.bin', bytes: new Uint8Array(maxGroupFileBytes + 1) })).toBe('too-big')
  expect(await groups.attach('cg-1', { path: at.dir })).toBe('failed')
  expect(await groups.attach('cg-1', { path: 'relative.png' })).toBe('failed')
  expect(await groups.attach('不存在的群', { name: 'a.png', bytes: PNG_HEAD })).toBe('failed')

  const otherGroupFile = await groups.attach('cg-2', { name: 'other.png', bytes: PNG_HEAD })
  if (typeof otherGroupFile === 'string') throw new Error('expected GroupFile')

  const badIds = ['', '../escape', 'a/b', 'a\\b', '/etc/passwd', 'not-a-uuid', '00000000-0000-0000-0000-000000000000']
  for (const bad of badIds) {
    expect(await groups.preview(bad)).toBeNull()
    expect(await groups.openFile(bad)).toBe(false)
    expect(await groups.say('cg-1', '看看', undefined, [bad])).toBe('failed')
  }
  // 跨群附件 id 不能发到当前群；超过上限个数也被拒绝。
  expect(await groups.say('cg-1', '看看', undefined, [otherGroupFile.id])).toBe('failed')
  const own = await groups.attach('cg-1', { name: 'ok.png', bytes: PNG_HEAD })
  if (typeof own === 'string') throw new Error('expected GroupFile')
  expect(await groups.say('cg-1', '太多了', undefined, Array.from({ length: maxGroupFiles + 1 }, () => own.id))).toBe('failed')
  expect((await groups.chat('cg-1'))!.messages).toEqual([])
})

it('say 带图片和文件时把清单和 base64 图片块写进 stdin，只有附件没文字也能发，记录里带 files', async () => {
  const at = await setup(), groups = at.open()
  const hash = createHash('sha256').update('cg-1').digest('hex').slice(0, 24)
  const img = await groups.attach('cg-1', { name: '截图.png', bytes: PNG_HEAD })
  const doc = await groups.attach('cg-1', { name: '日志.txt', bytes: Buffer.from('error line 1') })
  if (typeof img === 'string' || typeof doc === 'string') throw new Error('expected GroupFile')

  const imgPath = join(at.store, 'files', hash, img.id, '截图.png')
  const docPath = join(at.store, 'files', hash, doc.id, '日志.txt')

  // 有文字 + 图片 + 普通文件
  expect(await groups.say('cg-1', '帮我看看这个报错', undefined, [img.id, doc.id])).toBe('ok')
  await until(async () => expect((await at.inputs()).length).toBe(1))
  const [first] = await at.inputs()
  expect(first!.message.content).toEqual([
    { type: 'text', text: `帮我看看这个报错\n\n附件：\n- 截图.png：${imgPath}\n- 日志.txt：${docPath}` },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(PNG_HEAD).toString('base64') } },
  ])

  // 只有附件没有文字也能发
  expect(await groups.say('cg-1', '   ', undefined, [img.id])).toBe('ok')
  await until(async () => expect((await at.inputs()).length).toBe(2))
  const [, second] = await at.inputs()
  expect(second!.message.content).toEqual([
    { type: 'text', text: `附件：\n- 截图.png：${imgPath}` },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from(PNG_HEAD).toString('base64') } },
  ])

  // 群记录里两条 me 消息都带着完整的 GroupFile 数组
  const mine = (await groups.chat('cg-1'))!.messages.filter(message => message.from === 'me')
  expect(mine.map(message => ({ text: message.text, files: message.files }))).toEqual([
    { text: '帮我看看这个报错', files: [img, doc] },
    { text: '', files: [img] },
  ])

  // 没文字也没附件仍被拒绝
  expect(await groups.say('cg-1', '   ', undefined, [])).toBe('failed')
})

it('上限带进环境，歇着时改成不限会重开并删掉继承值，后台有活时不打断', async () => {
  const at = await setup(), groups = at.open(Date.now, undefined, 2000, 10000)
  await groups.say('cg-1', '问我')
  await until(() => expect(groups.count).toBe(0))
  expect((await at.calls())[0]?.limit).toBe(String(defaultContextLimit))
  expect((await groups.chat('cg-1'))?.context).toEqual({ used: 73000, limit: defaultContextLimit })
  chosen.lead = { ...follow, context: 0 }
  await groups.say('cg-1', '开工')
  await until(async () => expect((await at.said(groups)).at(-1)?.[1]).toBe('plan'))
  await until(async () => expect((await groups.chat('cg-1'))?.claude).toBeUndefined())
  expect((await at.calls()).map(call => call.limit)).toEqual([String(defaultContextLimit), undefined])
  chosen.lead = { ...follow, context: 200000 }
  expect(await groups.compact('cg-1')).toBe('ok')
  expect((await at.calls()).length).toBe(2)
  expect((await groups.chat('cg-1'))?.context).toMatchObject({ limit: 0, used: 13952, last: { before: 73000, after: 13952, auto: false } })
  expect(await groups.compact('cg-1')).toBe('small')
})

it('重开从日志尾部恢复，越过大行、子代理和合成行，文件追加后更新用量和上限', async () => {
  const at = await setup(), first = at.open()
  expect(await first.compact('cg-1')).toBe('small')
  await first.say('cg-1', '问我')
  await until(() => expect(first.count).toBe(0))
  await first.shutdown()
  const path = join(at.project, await at.session() + '.jsonl'), groups = at.open()
  const assistant = (input_tokens: number, model = 'x') => ({ type: 'assistant', message: { model, usage: { input_tokens } } })
  const boundary = { type: 'system', subtype: 'compact_boundary', timestamp: '2026-01-02T00:00:00Z', compactMetadata: { preTokens: 90000, postTokens: 13000, trigger: 'auto' } }
  await appendFile(path, [boundary, { text: '长'.repeat(120000) }, { ...assistant(1), isSidechain: true },
    { ...assistant(2), parent_tool_use_id: 'sub' }, assistant(3, '<synthetic>')].map(row => JSON.stringify(row)).join('\n') + '\n')
  const last = { at: Date.parse(boundary.timestamp), before: 90000, after: 13000, auto: true }
  expect((await groups.chat('cg-1'))?.context).toEqual({ used: 13000, last, limit: defaultContextLimit })
  chosen.lead = { ...follow, context: 100000 }
  await appendFile(path, JSON.stringify(assistant(60000)) + '\n')
  expect((await groups.chat('cg-1'))?.context).toEqual({ used: 60000, last, limit: 100000 })
  expect(await groups.compact('cg-1')).toBe('ok')
  expect((await at.calls())[1]?.args.slice(-2)).toEqual(['--resume', await at.session()])
  expect((await groups.chat('cg-1'))?.context?.used).toBe(13952)
  expect(await at.said(groups)).toHaveLength(2)
})

it('手动压缩独占结果，排在后面的话照送，摘要和压缩命令不进群', async () => {
  const at = await setup(), groups = at.open(), wait = join(at.dir, '等压缩')
  await groups.say('cg-1', '你好')
  await until(() => expect(groups.count).toBe(0))
  await writeFile(wait, '')
  const compact = groups.compact('cg-1'), next = groups.say('cg-1', '再来')
  await until(async () => expect((await groups.chat('cg-1'))?.context?.compacting).toBe(true))
  expect((await groups.groups())?.groups[0]?.busy).toBe(true)
  await until(async () => expect(await at.texts()).toEqual(['你好', '/compact', '再来']))
  expect(await next).toBe('ok')
  expect((await at.said(groups)).at(-1)).toEqual(['me', 'say', '再来'])
  await rm(wait)
  expect(await compact).toBe('ok')
  await until(() => expect(groups.count).toBe(0))
  expect((await at.said(groups)).map(item => item[2])).toEqual(['你好', '答：你好', '再来', '答：再来'])
  expect((await groups.chat('cg-1'))?.context).toEqual({ used: 73000, limit: defaultContextLimit,
    last: { at: expect.any(Number), before: 73000, after: 13952, auto: false } })
})

it.each(['压缩中', '压缩刚结束'])('压缩中发话，%s退出，重开只补发一次尚未记入会话的原话', async when => {
  const at = await setup(), groups = at.open(), wait = join(at.dir, '等压缩')
  await groups.say('cg-1', '你好')
  await until(() => expect(groups.count).toBe(0))
  await writeFile(wait, '')
  const compact = groups.compact('cg-1')
  await until(async () => expect((await at.texts()).at(-1)).toBe('/compact'))
  const next = groups.say('cg-1', '补回')
  await until(async () => expect((await at.texts()).at(-1)).toBe('补回'))
  expect(await next).toBe('ok')
  const pause = join(at.dir, '暂停记录')
  if (when === '压缩刚结束') {
    await writeFile(pause, '')
    await rm(wait)
    expect(await compact).toBe('ok')
    expect((await groups.chat('cg-1'))?.claude).toBeDefined()
  }
  await groups.shutdown()
  if (when === '压缩中') expect(await compact).toBe('failed')
  expect((await at.entry()).interrupted.delivery.inputs).toMatchObject([{ words: '补回' }])
  await rm(when === '压缩中' ? wait : pause)
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.said(again)).at(-1)?.[2]).toBe('答：补回'))
  await until(async () => expect(await at.entry()).not.toHaveProperty('interrupted'))
  await again.resume()
  expect(await at.texts()).toEqual(['你好', '/compact', '补回', '补回'])
  expect((await at.said(again)).filter(item => item[2]?.includes('补回'))).toEqual([
    ['me', 'say', '补回'], ['claude', 'say', '答：补回']])
})

it('压缩中刚排进队列的话，立即退出也记入中断记录', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '你好')
  await until(() => expect(groups.count).toBe(0))
  await writeFile(join(at.dir, '等压缩'), '')
  const compact = groups.compact('cg-1')
  await until(async () => expect((await at.texts()).at(-1)).toBe('/compact'))
  const next = groups.say('cg-1', '刚发出')
  await groups.shutdown()
  expect(await next).toBe('ok')
  expect(await compact).toBe('failed')
  expect((await at.entry()).interrupted.delivery.inputs).toMatchObject([{ words: '刚发出' }])
})

it('只剩后台活时，压缩结果不抵消欠总指挥的无标签回复', async () => {
  const at = await setup(), groups = at.open(), wait = join(at.dir, '等压缩')
  await groups.say('cg-1', '开工')
  await until(async () => expect((await groups.chat('cg-1'))?.context?.used).toBe(73000))
  await until(async () => expect((await groups.chat('cg-1'))?.claude).toBeUndefined())
  await writeFile(wait, '')
  const compact = groups.compact('cg-1')
  expect(await groups.say('cg-1', '进度如何')).toBe('ok')
  await rm(wait)
  expect(await compact).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'say', '答：进度如何']))
})

it('压缩中收到重启前派活的结果，补通知和压缩结果互不阻塞', async () => {
  const at = await setup(), groups = at.open(), wait = join(at.dir, '等压缩')
  await groups.say('cg-1', '开工')
  await until(async () => expect((await at.said(groups)).at(-1)?.[1]).toBe('plan'))
  const codex = run('codex-worker/1', await at.session())
  at.runs.push(codex)
  await groups.shutdown()
  const again = at.open()
  await again.resume()
  await until(async () => expect((await again.chat('cg-1'))?.claude).toBeUndefined())
  await writeFile(wait, '')
  const compact = again.compact('cg-1')
  await until(async () => expect((await at.texts()).at(-1)).toBe('/compact'))
  Object.assign(codex, { state: 'done', endedAt: Date.now() })
  claude(again).stdout.emit('data', '{"type":"system","subtype":"background_tasks_changed","tasks":[]}\n')
  await until(async () => expect((await at.texts()).at(-1)).toContain('Codex「改查询」做完了，报告：'))
  await rm(wait)
  expect(await compact).toBe('ok')
  await until(async () => expect((await at.said(again)).slice(-2)).toEqual([
    ['codex', 'report', '改快了一半。'], ['claude', 'summary', '收到交回了。']]))
})

it.each([false, true])('手动压缩前交回的一轮照常发到群里，普通结果不结算压缩（这一轮自动压缩过：%s）', async auto => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '开工')
  await until(async () => expect((await groups.chat('cg-1'))?.context?.used).toBe(73000))
  await until(async () => expect((await groups.chat('cg-1'))?.claude).toBeUndefined())
  await writeFile(join(at.dir, '压缩前交回'), '')
  if (auto) await writeFile(join(at.dir, '交回时自动压缩'), '')
  expect(await groups.compact('cg-1')).toBe('ok')
  expect((await at.said(groups)).map(item => item[2])).toEqual(['开工', '先改。', '先交回。'])
  expect((await groups.chat('cg-1'))?.context?.used).toBe(13952)
  expect(groups.count).toBe(0)
})

it('压缩未开始就收到空结果也结束请求', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '你好')
  await until(() => expect(groups.count).toBe(0))
  await writeFile(join(at.dir, '直接拒绝'), '')
  expect(await groups.compact('cg-1')).toBe('failed')
  expect(groups.count).toBe(0)
  expect(await at.said(groups)).toHaveLength(2)
})

it('手动压缩失败和可压内容太少分别返回，不误报到群里；干活和待接回时都拒绝', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '你好')
  await until(() => expect(groups.count).toBe(0))
  for (const [error, result] of [['too_few_groups', 'small'], ['other', 'failed']] as const) {
    await writeFile(join(at.dir, '压缩错误'), error)
    expect(await groups.compact('cg-1')).toBe(result)
    expect((await groups.chat('cg-1'))?.context?.compacting).toBeUndefined()
    expect(await at.said(groups)).toHaveLength(2)
  }
  await groups.say('cg-1', '一直干')
  expect(await groups.compact('cg-1')).toBe('busy')
  await groups.shutdown()
  expect(await at.open().compact('cg-1')).toBe('busy')
})

it('接回压缩时检查登录，未登录照常返回，点都停下后不再发压缩命令', async () => {
  const at = await setup(), first = at.open()
  await first.say('cg-1', '你好')
  await until(() => expect(first.count).toBe(0))
  await first.shutdown()
  const groups = at.open(), ready = await at.available(), gate = Promise.withResolvers<typeof ready>()
  at.available.mockResolvedValueOnce({ ...ready, state: { agent: 'claude', available: false, problem: 'signed-out' } })
  expect(await groups.compact('cg-1')).toBe('signed-out')
  at.available.mockClear().mockReturnValueOnce(gate.promise)
  const result = groups.compact('cg-1')
  await until(() => expect(at.available).toHaveBeenCalledOnce())
  await groups.halt('cg-1')
  gate.resolve(ready)
  expect(await result).toBe('failed')
  expect(await at.texts()).toEqual(['你好'])
})

it('单独等派活交回时压缩，退出只接回派活', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '开工')
  await until(async () => expect((await groups.chat('cg-1'))?.context?.used).toBe(73000))
  await until(async () => expect((await groups.chat('cg-1'))?.claude).toBeUndefined())
  at.runs.push(run('codex-worker/1', await at.session()))
  await writeFile(join(at.dir, '等压缩'), '')
  const result = groups.compact('cg-1')
  await until(async () => expect((await at.texts()).at(-1)).toBe('/compact'))
  await groups.shutdown()
  expect(await result).toBe('failed')
  expect((await at.entry()).interrupted).toEqual({ at: expect.any(Number), runs: ['codex-worker/1'] })
})

it.each(['都停下', '退出监控台', '压缩时退出'])('手动压缩遇到%s返回失败，单独压缩不留中断记录', async action => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '你好')
  await until(() => expect(groups.count).toBe(0))
  await writeFile(join(at.dir, action === '压缩时退出' ? action : '等压缩'), '')
  const result = groups.compact('cg-1')
  await until(async () => expect((await at.texts()).at(-1)).toBe('/compact'))
  if (action === '都停下') await groups.halt('cg-1')
  if (action === '退出监控台') await groups.shutdown()
  expect(await result).toBe('failed')
  expect(await at.entry()).not.toHaveProperty('interrupted')
  expect(at.notify).not.toHaveBeenCalled()
})

it.each([true, false])('自动压缩成功与否都继续原回合，群里只有原回复，成功为 %s', async success => {
  const at = await setup(), groups = at.open(), wait = join(at.dir, '等压缩')
  await groups.say('cg-1', '你好')
  await until(() => expect(groups.count).toBe(0))
  if (!success) await writeFile(join(at.dir, '压缩错误'), 'other')
  await writeFile(wait, '')
  await groups.say('cg-1', '自动压缩')
  await until(async () => expect((await groups.chat('cg-1'))?.context?.compacting).toBe(true))
  await rm(wait)
  await until(() => expect(groups.count).toBe(0))
  expect((await groups.chat('cg-1'))?.context).toEqual({ used: 73000, limit: defaultContextLimit,
    ...(success && { last: { at: expect.any(Number), before: 73000, after: 13952, auto: true } }) })
  expect((await at.said(groups)).slice(2)).toEqual([['me', 'say', '自动压缩'], ['claude', 'say', '接着说']])
})

it('分工页给「分工和收尾」「做界面」选的模型，下一次开工就用上；跟着设置走时什么都不加', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  await until(() => expect(groups.count).toBe(0))
  expect((await at.calls())[0]!.args).not.toContain('--model')
  chosen.lead = { ...follow, model: 'opus', effort: 'high' }
  expect(await groups.say('cg-1', '问我')).toBe('ok')
  await until(async () => expect((await at.calls()).length).toBe(2))
  expect((await at.calls())[1]!.args.join(' ')).toContain('--model opus --effort high')
  expect((await groups.groups())!.roles).toBe(true)
  expect(rulesWith({ model: 'sonnet', effort: 'max' })).toContain('model 填 sonnet，effort 填 max')
  expect(rulesWith({ model: 'default', effort: 'low' })).toContain('（Agent 工具的 effort 填 low）')
  expect(rulesWith(follow)).not.toContain('Agent 工具的')
})

it('已发送附件的大写编号不能用来删除、打开、预览或再次发送', async () => {
  const at = await setup(), groups = at.open()
  const file = await groups.attach('cg-1', { name: '截图.png', bytes: PNG_HEAD })
  if (typeof file === 'string') throw new Error('附件没存好')
  expect(await groups.say('cg-1', '看这个', undefined, [file.id])).toBe('ok')
  const upper = file.id.toUpperCase()
  // 区分大小写的卷也让两个拼法都能找到文件。
  const dir = join(at.store, 'files', createHash('sha256').update('cg-1').digest('hex').slice(0, 24), upper)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, file.name), PNG_HEAD)
  expect(await groups.discard('cg-1', upper)).toBe(false)
  expect(await groups.openFile(upper)).toBe(false)
  expect(await groups.preview(upper)).toBeNull()
  expect(await groups.say('cg-1', '再看', undefined, [upper])).toBe('failed')
  expect(await groups.openFile(file.id)).toBe(true)
})

it('附件目录不可写时删除返回失败，恢复权限后能重试', async () => {
  const at = await setup(), groups = at.open()
  const file = await groups.attach('cg-1', { name: '截图.png', bytes: PNG_HEAD })
  if (typeof file === 'string') throw new Error('附件没存好')
  const dir = join(at.store, 'files', createHash('sha256').update('cg-1').digest('hex').slice(0, 24), file.id)
  await chmod(dir, 0o500)
  try {
    expect(await groups.discard('cg-1', file.id)).toBe(false)
  } finally { await chmod(dir, 0o700) }
  expect(await groups.discard('cg-1', file.id)).toBe(true)
})

it('发之前去掉的附件删掉存下的那份；发出去过的、别的群的不删', async () => {
  const at = await setup(), groups = at.open()
  const hash = createHash('sha256').update('cg-1').digest('hex').slice(0, 24)
  const kept = await groups.attach('cg-1', { name: '留着.txt', bytes: Buffer.from('a') })
  const gone = await groups.attach('cg-1', { name: '不要了.txt', bytes: Buffer.from('b') })
  if (typeof kept === 'string' || typeof gone === 'string') throw new Error('expected GroupFile')
  expect(await groups.discard('cg-2', gone.id)).toBe(false)
  expect(await groups.discard('cg-1', gone.id)).toBe(true)
  await expect(stat(join(at.store, 'files', hash, gone.id))).rejects.toThrow()
  expect(await groups.openFile(gone.id)).toBe(false)
  expect(await groups.say('cg-1', '看这个', undefined, [kept.id])).toBe('ok')
  expect(await groups.discard('cg-1', kept.id)).toBe(false)
  expect((await stat(join(at.store, 'files', hash, kept.id, '留着.txt'))).isFile()).toBe(true)
})

it('审查计数只取最后一个非空行的完整计数', () => {
  expect(reviewBlockerCount('举例挡上线：42，没有单独计数行')).toBeUndefined()
  expect(reviewBlockerCount('挡上线：42\n后面还有正文')).toBeUndefined()
  expect(reviewBlockerCount('挡上线：42只是示例')).toBeUndefined()
  expect(reviewBlockerCount('挡上线：42\n  挡上线：3  \r\n  \n')).toBe(3)
})

it('failed 消息按原因说大白话，认不出时说「出错停下了」；审查按结果发简短消息且不贴原文', async () => {
  expect(reviewBlockerCount('## 挡上线\n1. A\n\n挡上线：3\n')).toBe(3)
  expect(reviewBlockerCount('挡上线: 0')).toBe(0)
  expect(reviewBlockerCount('没有这一行')).toBeUndefined()

  // formatRunMessage 覆盖全部失败原因与认不出
  expect(formatRunMessage(run('codex-worker/1', 's', { title: '合并前自动跑测试', state: 'failed', exitCode: 124, reason: 'stalled' }))).toEqual({
    kind: 'failed',
    text: '「合并前自动跑测试」15 分钟没有进展，被自动停下了，已经改的文件留着。想接着做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/2', 's', { title: '大重构', state: 'failed', exitCode: 124, reason: 'time-limit' }))).toEqual({
    kind: 'failed',
    text: '「大重构」运行时间太长，被自动停下了，已经改的文件留着。想接着做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('agy-worker/3', 's', { title: '写测试', state: 'failed', exitCode: 75, reason: 'handoff' }))).toEqual({
    kind: 'failed',
    text: '「写测试」额度用完或需要换人接手，已经改的文件留着。想接着做或换个助手，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/4', 's', { title: '修接口', state: 'failed', exitCode: 1, reason: 'quota' }))).toEqual({
    kind: 'failed',
    text: '「修接口」额度用完了，已经改的文件留着。等额度恢复或换个助手，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/5', 's', { title: '查日志', state: 'failed', exitCode: 1, reason: 'signed-out' }))).toEqual({
    kind: 'failed',
    text: '「查日志」还没登录或登录已过期，已经改的文件留着。登录好后，在下面说一句就接着做。',
  })
  expect(formatRunMessage(run('agy-worker/6', 's', { title: '跑脚本', state: 'failed', exitCode: 1, reason: 'sandbox' }))).toEqual({
    kind: 'failed',
    text: '「跑脚本」要做的操作没有权限，被拦下了，已经改的文件留着。想换个做法，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/7', 's', { title: '查文档', state: 'failed', exitCode: 1, reason: 'network' }))).toEqual({
    kind: 'failed',
    text: '「查文档」网络超时没连上，已经改的文件留着。想重做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/8', 's', { title: '长任务', state: 'lost', reason: 'lost' }))).toEqual({
    kind: 'failed',
    text: '「长任务」中途断了，没留下结束记录，已经改的文件留着。想重做或接着做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/9', 's', { title: '改配置', state: 'failed', exitCode: 1 }))).toEqual({
    kind: 'failed',
    text: '「改配置」出错停下了。想重做或换个做法，在下面说一句就行。',
  })

  expect(formatRunMessage(run('codex-review/r2', 's', { role: 'review', title: '审查 shop', state: 'done', exitCode: 2 }), '挡上线：2\n')).toEqual({
    kind: 'report',
    text: '代码审查发现 2 处要改的问题。',
  })
  expect(formatRunMessage(run('codex-review/r3', 's', { role: 'review', title: '审查 shop', state: 'done', exitCode: 3 }), '挡上线：1\n')).toEqual({
    kind: 'ask',
    text: '「审查 shop」两轮后还剩 1 处问题，要你拍板。',
    options: ['继续修再审一轮', '按现在的上线'],
  })
  expect(formatRunMessage(run('codex-review/r3f', 's', { role: 'review', title: '审查 shop', state: 'failed', exitCode: 3 }), '没有计数行\n')).toEqual({
    kind: 'ask',
    text: '「审查 shop」两轮后还有问题，要你拍板。',
    options: ['继续修再审一轮', '按现在的上线'],
  })

  // 通过 sweep 端到端验证：failed 带原因、审查通过/有问题/两轮后三种消息、审查 exit 2/3 不当出错且不贴原文
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  const session = await at.session()
  const t0 = Date.now()

  at.runs.push(
    run('codex-worker/10', session, { title: '合并前自动跑测试', state: 'failed', exitCode: 124, reason: 'stalled', endedAt: t0 + 1 }),
    run('codex-worker/11', session, { title: '未知错误任务', state: 'failed', exitCode: 1, endedAt: t0 + 2 }),
    run('codex-review/20', session, { role: 'review', title: '审查 shop', state: 'done', exitCode: 0, endedAt: t0 + 3 }),
    run('codex-review/21', session, { role: 'review', title: '审查 shop', state: 'done', exitCode: 2, endedAt: t0 + 4 }),
    run('codex-review/22', session, { role: 'review', title: '审查 shop', state: 'done', exitCode: 2, endedAt: t0 + 5 }),
    run('codex-review/23', session, { role: 'review', title: '审查 shop', state: 'done', exitCode: 3, endedAt: t0 + 6 }),
    run('codex-review/24', session, { role: 'review', title: '审查 shop', state: 'done', exitCode: 3, endedAt: t0 + 7 }),
    // 即使有 review run 带着 exitCode 2 且 state 误标为 failed，也不当出错报
    run('codex-review/25', session, { role: 'review', title: '审查 shop', state: 'failed', exitCode: 2, endedAt: t0 + 8 }),
  )
  at.reports.set('codex-review/20', '## 挡上线\n无\n## 建议\n1. src/a.ts:10 — 细节建议\n\n挡上线：0\n')
  at.reports.set('codex-review/21', '## 挡上线\n1. src/a.ts:10 — 会丢数据\n2. src/b.ts:20 — 越权\n\n挡上线：2\n')
  at.reports.set('codex-review/22', '## 挡上线\n1. 少写了末尾计数行\n')
  at.reports.set('codex-review/23', '## 挡上线\n1. src/a.ts:10 — 仍未修复\n\n挡上线：1\n')
  at.reports.set('codex-review/24', '## 挡上线\n1. 仍未修复但没写数字\n')
  at.reports.set('codex-review/25', '## 挡上线\n1. src/c.ts:5 — 问题\n\n挡上线：1\n')

  await groups.groups()
  const posted = (await groups.chat('cg-1'))!.messages.filter(message => message.from === 'codex' || message.from === 'antigravity')
  expect(posted.map(message => [message.from, message.kind, message.text, message.options])).toEqual([
    ['codex', 'failed', '「合并前自动跑测试」15 分钟没有进展，被自动停下了，已经改的文件留着。想接着做，在下面说一句就行。', undefined],
    ['codex', 'failed', '「未知错误任务」出错停下了。想重做或换个做法，在下面说一句就行。', undefined],
    ['codex', 'report', '代码审查通过了。', undefined],
    ['codex', 'report', '代码审查发现 2 处要改的问题。', undefined],
    ['codex', 'report', '代码审查发现要改的问题。', undefined],
    ['codex', 'ask', '「审查 shop」两轮后还剩 1 处问题，要你拍板。', ['继续修再审一轮', '按现在的上线']],
    ['codex', 'ask', '「审查 shop」两轮后还有问题，要你拍板。', ['继续修再审一轮', '按现在的上线']],
    ['codex', 'report', '代码审查发现 1 处要改的问题。', undefined],
  ])
  // 群消息里绝不出现审查原文内容
  for (const message of posted) {
    expect(message.text).not.toContain('src/a.ts')
    expect(message.text).not.toContain('细节建议')
    expect(message.text).not.toContain('src/c.ts')
  }
})

it('两道未答拍板时打字只关最近一道，点选项只关对应那道，发附件或问进度不清掉别的', async () => {
  const ask1: GroupMessage = { id: 'a1', at: 1, from: 'claude', kind: 'ask', text: '清空测试库吗？', options: ['同意'] }
  const ask2: GroupMessage = { id: 'a2', at: 2, from: 'claude', kind: 'ask', text: '清空生产库吗？', options: ['同意'] }
  const ask3: GroupMessage = { id: 'a3', at: 3, from: 'codex', kind: 'ask', text: '代码审查两轮后还剩 1 处问题，要你拍板。', options: ['继续修再审一轮', '按现在的上线'] }
  const pic = { id: 'f1', name: '报错.png', kind: 'image' as const, size: 10 }

  // 自己打字只关最近未答的那一道，早先的保留。
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '同意' }])]).toEqual(['a1'])
  expect([...openAsks([ask1, ask2, ask3, { id: 'm1', at: 4, from: 'me', kind: 'say', text: '先修' }])]).toEqual(['a1', 'a2'])
  // 点选项只关对应那一道。
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '同意', answer: 'a1' }])]).toEqual(['a2'])
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '同意', answer: 'a2' }])]).toEqual(['a1'])
  // 点完最近一道后再打字，才关掉剩下的那一道。
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '同意', answer: 'a2' }, { id: 'm2', at: 4, from: 'me', kind: 'say', text: '第一题也同意' }])]).toEqual([])
  // 问进度或发附件都不清掉其余未答的拍板。
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '进度怎么样了？' }])]).toEqual(['a1'])
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '', files: [pic] }])]).toEqual(['a1'])
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '看看截图', files: [pic] }])]).toEqual(['a1'])

  // 端到端：两道拍板未答时，问进度或发附件只关最近一道，群仍保持 waiting，更早那道仍可点选项。
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '两个问题')
  await until(async () => expect((await groups.chat('cg-1'))!.messages.filter(message => message.kind === 'ask')).toHaveLength(2))
  const [first, second] = (await groups.chat('cg-1'))!.messages.filter(message => message.kind === 'ask')
  expect(await groups.say('cg-1', '进度怎么样了？')).toBe('ok')
  expect([...openAsks((await groups.chat('cg-1'))!.messages)]).toEqual([first!.id])
  expect((await groups.groups())!.groups[0]!.waiting).toBe(true)
  expect(await groups.say('cg-1', '同意', second!.id)).toBe('failed')
  expect(await groups.say('cg-1', '同意', first!.id)).toBe('ok')
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)

  // 再来两道拍板，只发附件也不清掉更早那一道。
  await groups.say('cg-1', '两个问题')
  await until(async () => expect((await groups.chat('cg-1'))!.messages.filter(message => message.kind === 'ask')).toHaveLength(4))
  const [third, fourth] = (await groups.chat('cg-1'))!.messages.filter(message => message.kind === 'ask').slice(2)
  const file = await groups.attach('cg-1', { name: '图.png', bytes: PNG_HEAD })
  if (typeof file === 'string') throw new Error('附件没存好')
  expect(await groups.say('cg-1', '', undefined, [file.id])).toBe('ok')
  expect([...openAsks((await groups.chat('cg-1'))!.messages)]).toEqual([third!.id])
  expect((await groups.groups())!.groups[0]!.waiting).toBe(true)
  expect(await groups.say('cg-1', '同意', fourth!.id)).toBe('failed')
  expect(await groups.say('cg-1', '同意', third!.id)).toBe('ok')
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)
})

it('审查 exit 3 发成带两个选项的拍板并计入待办，点选项后交给 Claude；exit 2 仍是普通汇报', async () => {
  let now = Date.now()
  const at = await setup(), groups = at.open(() => now)
  await groups.say('cg-1', '在吗')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'say', '答：在吗']))
  const session = await at.session()

  // exit 2：普通 report，不带选项、不进待办、不触发拍板提醒。
  const round1 = run('codex-review/r1', session, { role: 'review', title: '审查 shop', state: 'done', exitCode: 2, endedAt: now + 1 })
  at.reports.set(round1.id, '## 挡上线\n1. 问题\n\n挡上线：2\n')
  at.runs.push(round1)
  now += 2000
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)
  const afterRound1 = (await groups.chat('cg-1'))!.messages
  const r1Msg = afterRound1.find(message => message.run === round1.id)
  expect(r1Msg).toMatchObject({ from: 'codex', kind: 'report', text: '代码审查发现 2 处要改的问题。' })
  expect(r1Msg?.options).toBeUndefined()
  expect(openAsks(afterRound1).size).toBe(0)
  expect(at.notify).not.toHaveBeenCalled()

  // exit 3：发成 codex 的 ask，带两个选项（第一个推荐），计入 openAsks 并触发通知。
  const round2 = run('codex-review/r2', session, { role: 'review', title: '审查 shop', state: 'done', exitCode: 3, endedAt: now + 2 })
  at.reports.set(round2.id, '## 挡上线\n1. 问题一\n2. 问题二\n\n挡上线：2\n')
  at.runs.push(round2)
  now += 2000
  expect((await groups.groups())!.groups[0]!.waiting).toBe(true)
  const afterRound2 = (await groups.chat('cg-1'))!.messages
  const r2Msg = afterRound2.find(message => message.run === round2.id)
  expect(r2Msg).toMatchObject({
    from: 'codex',
    kind: 'ask',
    text: '「审查 shop」两轮后还剩 2 处问题，要你拍板。',
    options: ['继续修再审一轮', '按现在的上线'],
  })
  expect([...openAsks(afterRound2)]).toEqual([r2Msg!.id])
  expect(at.notify).toHaveBeenCalledWith('cg-1', '网店', expect.objectContaining({ id: r2Msg!.id, from: 'codex', kind: 'ask' }))

  // 点选项后正常交给群里的 Claude，原题带清楚，且该拍板关闭、不可重复点。
  expect(await groups.say('cg-1', '继续修再审一轮', r2Msg!.id)).toBe('ok')
  const expectedPrompt = '你问的这一条：\n「审查 shop」两轮后还剩 2 处问题，要你拍板。\n\n我选：继续修再审一轮'
  await until(async () => expect((await at.texts()).at(-1)).toBe(expectedPrompt))
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'say', '答：' + expectedPrompt]))
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)
  expect(openAsks((await groups.chat('cg-1'))!.messages).size).toBe(0)
  expect(await groups.say('cg-1', '按现在的上线', r2Msg!.id)).toBe('failed')
})

it('报告这次没读到：看板照常打开，先用默认的说法，下一轮读到了再换', async () => {
  const at = await setup()
  let now = Date.now()
  at.runs.push(run('a', '桌面', { title: '改首页', dir: at.dir, state: 'done', startedAt: now - 2, lastAt: now - 1 }))
  const groups = at.open(() => now), text = async () => (await groups.board())!.items.map(item => item.text)
  at.detail.mockRejectedValueOnce(new Error('读不到'))
  expect(await text()).toEqual(['「改首页」做完了。'])
  at.detail.mockResolvedValueOnce(null as never)
  expect(await text()).toEqual(['「改首页」做完了。'])
  expect(await text()).toEqual(['改快了一半。'])
})

it('看板上列着的消息超出最近 400 条也带上，点了能跳过去', async () => {
  const at = await setup()
  await mkdir(at.store)
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { dir: at.dir, session: '群里' } }))
  const now = Date.now(), say = (id: string, kind: GroupMessage['kind'], n: number): GroupMessage => ({ id, from: 'claude', kind, at: now - 10_000 + n, text: id })
  const write = (messages: GroupMessage[]) => writeFile(join(at.store, createHash('sha256').update('cg-1').digest('hex').slice(0, 24) + '.jsonl'), messages.map(m => JSON.stringify(m) + '\n').join(''))
  await write([say('最早', 'say', 0), say('老问题', 'ask', 1), ...Array.from({ length: 450 }, (_, n) => say('话' + n, 'say', n + 2))])
  const messages = (await at.open(() => now).chat('cg-1'))!.messages
  expect([messages[0]!.id, messages.length]).toEqual(['老问题', 451])
  // 今天较早的总结、Claude 最后一条出错，看板上列着的也一样跳得过去。
  const later = Array.from({ length: 450 }, (_, n): GroupMessage => ({ ...say('报' + n, 'report', n + 2), from: 'codex' }))
  await write([say('最早', 'say', 0), say('总结', 'summary', 1), ...later])
  expect((await at.open(() => now).chat('cg-1'))!.messages[0]!.id).toBe('总结')
  await write([say('最早', 'say', 0), say('出错', 'failed', 1), ...later])
  expect((await at.open(() => now).chat('cg-1'))!.messages[0]!.id).toBe('出错')
})

it('点选项时把原题一字不改地带回去，名字里的记号不丢', async () => {
  const at = await setup()
  await mkdir(at.store)
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { dir: at.dir } }))
  await writeFile(join(at.store, createHash('sha256').update('cg-1').digest('hex').slice(0, 24) + '.jsonl'),
    JSON.stringify({ id: '题', from: 'claude', kind: 'ask', at: Date.now() - 1000, text: '删除 `foo**bar` 和 _test_ 吗？', options: ['删除'] }) + '\n')
  const groups = at.open()
  expect(await groups.say('cg-1', '删除', '题')).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：你问的这一条：\n删除 `foo**bar` 和 _test_ 吗？\n\n我选：删除'))
})
