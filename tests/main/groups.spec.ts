import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { assignment } from '../../src/main/direct-dispatch.ts'
import { Previews } from '../../src/main/preview.ts'
import { handoff } from '../../src/main/handoff.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import { Dispatch } from '../../src/main/dispatch.ts'
import { formatRunMessage, Groups, parseSpeech, plainReport, renderPreviewImage, reviewBlockerCount, rulesWith, SHUTDOWN_WAIT_MS } from '../../src/main/groups.ts'
import { askOutcomes, defaultContextLimit, maxGroupFileBytes, maxGroupFiles, openAsks, type AgentQuota, type DispatchRun, type GroupMessage } from '../../src/shared/dispatch.ts'

import { chosen, cleanups, follow, setup, until } from './groups-fixture.ts'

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

const run = (id: string, session: string, more: Partial<DispatchRun> = {}): DispatchRun => ({ id, agent: 'codex', role: 'write', model: '', title: '改查询', dir: '', session, state: 'running', startedAt: Date.now(), lastAt: Date.now(), steps: [], files: 0, ...more })

it('说一句就开工：分工发到群里，Codex 做完用自己的名字汇报，最后收尾；自言自语不发', async () => {
  const at = await setup(), groups = at.open(Date.now, undefined, undefined, 60)
  expect(await groups.say('cg-1', ' 开工 ')).toBe('ok')
  await until(async () => expect(await at.said(groups)).toEqual([['me', 'say', '开工'], ['claude', 'plan', '先改。']]))
  const [call] = await at.calls(), session = await at.session()
  expect(call!.cwd).toBe(at.dir)
  // 权限跟总指挥自己的 Claude 设置走，监控台不替他放开。
  expect(call!.args.join(' ')).not.toMatch(/--permission-mode|dangerously/u)
  expect(call!.args).toEqual(expect.arrayContaining(['--permission-prompts', 'host', '--permission-prompt-tool', 'stdio', '--disallowedTools', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode', '--session-id', session, '--append-system-prompt', rulesWith(chosen.ui)]))
  at.runs.push(run('codex-worker/1', session), run('codex-worker/别人的', 'other'))
  await until(async () => {
    const chat = (await groups.chat('cg-1'))!
    expect([chat.runs.map(item => item.id), chat.claude]).toEqual([['codex-worker/1'], undefined])
  })
  // 群自己那段 Claude 会话的编号带给界面，用来认出「另有对话」里哪个是群自己。
  expect((await groups.groups())!.groups[0]).toMatchObject({ busy: true, waiting: false, sessions: [session] })
  Object.assign(at.runs[0]!, { state: 'done', endedAt: Date.now() })
  // 后台那件活结束的通知里带着交回，Claude 接着收尾；汇报排在收尾前面。
  expect(await groups.say('cg-1', '交回')).toBe('ok')
  await until(async () => expect((await at.said(groups)).slice(2).filter(item => item[0] !== 'me')).toEqual([['codex', 'report', '改快了一半。'], ['claude', 'summary', '全做完了。']]))
  expect(at.notify.mock.calls.map(([key, name, message]) => [key, name, message.kind])).toEqual([['cg-1', '网店', 'summary']])
  expect(await at.texts()).toEqual(['开工', '交回'])
  // 没活了就收掉进程；再说话接着同一段对话。
  await until(() => expect(groups.count).toBe(0))
  await until(() => expect(() => process.kill(call!.pid, 0)).toThrow(/ESRCH/u))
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
  expect((await at.entry()).past).toEqual([first])
  await until(async () => expect((await at.texts())[1]).toContain('总指挥现在说：\n你问的这一条：\n用哪个？\n\n我选：甲'))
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
  const at = await setup(), groups = at.open(Date.now, undefined, undefined, 60)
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

it.each(['一段文字', '一组内容块'])('干活途中插的话并进当前这一轮，记成附件（%s），这一轮做完就算收尾，重启也不再发一遍', async form => {
  const at = await setup(), groups = at.open(Date.now, undefined, undefined, 60)
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const file = join(at.project, await at.session() + '.jsonl'), marker = join(at.dir, '暂停记录')
  await writeFile(marker, '')
  await groups.say('cg-1', '再检查一遍')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  const id = (await groups.chat('cg-1'))!.messages.findLast(message => message.text === '再检查一遍')!.id
  await appendFile(file, JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', source_uuid: id,
    prompt: form === '一段文字' ? '再检查一遍' : [{ type: 'text', text: '再检查一遍' }] } }) + '\n')
  claude(groups).stdout.emit('data', '{"type":"result","subtype":"success","is_error":false}\n')
  await until(() => expect(groups.count).toBe(0))
  await groups.shutdown()
  await rm(marker)
  const again = at.open()
  await again.resume()
  await new Promise(resolve => setTimeout(resolve, 150))
  expect(await at.texts()).toHaveLength(2)
  await again.shutdown()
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
  // 后台可能早已扫过一次空列表，主动复现这次扫描。
  await groups.chat('cg-1')
  const lost = run('codex-worker/1', await at.session(), { state: 'lost', title: '已断的旧活', startedAt: now, lastAt: now })
  at.runs.push(lost)
  // 先等空列表的缓存过期，第一次看到中断时还要等退出记录。
  now += 2000
  expect((await groups.chat('cg-1'))!.messages.some(m => m.run === lost.id)).toBe(false)
  now += 2000
  expect((await groups.chat('cg-1'))!.messages.at(-1)).toMatchObject({ run: lost.id, from: 'codex', kind: 'failed' })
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
  const again = at.open(() => now, undefined, undefined, 60)
  await again.resume()
  await until(async () => expect(await at.texts()).toHaveLength(2))
  expect((await at.calls())[1]!.args.slice(-2)).toEqual(['--resume', session])
  const prompt = (await at.texts())[1]!
  expect(prompt).toContain('监控台刚重启，你上一轮被打断了')
  expect(prompt).toContain('还在跑的活：Codex「改查询」')
  await until(async () => expect((await again.chat('cg-1'))!.claude).toBeUndefined())
  // 在等 Codex 交回，不算 Claude 自己也在做。
  expect((await again.board())!.items.filter(item => item.kind === 'running').map(item => item.from)).toEqual(['codex'])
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
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 的额度用完了，12:10 重置，到时再说一句就接着干。急的话在消息里加上 @Codex 或 @Antigravity 再发一次，就直接交给它做。']))
  await groups.say('cg-1', '一周')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 的额度用完了，12月21日 13:00 重置，到时再说一句就接着干。急的话在消息里加上 @Codex 或 @Antigravity 再发一次，就直接交给它做。']))
  await groups.say('cg-1', '别处时区')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'failed', 'Claude Code 的额度用完了。等额度重置后再说一句就接着干。急的话在消息里加上 @Codex 或 @Antigravity 再发一次，就直接交给它做。']))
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
  })) at.runs.push(run(id, '桌面', { dir, startedAt: now }))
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
  for (const dir of [repo, tree, repo + '-wt/已删', join(at.dir, '子目录'), at.home]) at.runs.push(run(dir, '', { dir, startedAt: 1 }))
  const groups = at.open()
  expect((await groups.chat('cg-1'))!.outside.map(item => item.dir)).toEqual(at.runs.slice(0, 4).map(item => item.dir))
  expect((await groups.chat('总目录'))!.outside.map(item => item.dir)).toEqual([at.home])
})

it('群外只列还在跑和本地今天结束的，按开工倒序、只带最近六步；群自己派的仍归原会话', async () => {
  const at = await setup(), dir = at.dir, midnight = new Date(2026, 11, 18).getTime()
  await mkdir(at.store)
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { models: {}, dir, session: '群里' } }))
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
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { models: {}, dir, session: '群里' }, 'cg-2': { models: {}, dir: other } }))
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

it('委员会选址能看到左栏的旧群，登记同一项目两次不重复', async () => {
  const chat = (dir: string, hidden = false) => ({ dir, hidden })
  const at = await setup([{ key: 'cg-1', name: '甲', chats: [chat('/a'), chat('/b'), chat('/b')] }, { key: 'dir:/c', name: 'c', chats: [chat('/c', true)] }, { key: 'cg-2', name: '空', chats: [] }])
  await mkdir(at.store)
  await writeFile(join(at.store, 'groups.json'), '{}')
  const groups = at.open(), key = await groups.registerProject(at.dir, '立项', '要求', {})
  expect(await groups.registerProject(at.dir, '立项', '要求', {})).toBe(key)
  expect(await groups.folders()).toEqual(['/b', at.dir])
  expect((await groups.groups())!.groups.map(group => [group.name, group.dir])).toEqual([['shop', at.dir]])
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

it('文件夹不会变来变去：按文件夹成的群只在那个文件夹开工，派生对话再多也不换；页面写着哪个就是哪个；登记工作树就在工作树里开工', async () => {
  const chat = (dir: string) => ({ dir, hidden: false })
  const source = [{ key: 'dir:/work/shop', name: 'shop', chats: [chat('/work/other'), chat('/work/other'), chat('/work/shop')] }, { key: 'cg-1', name: '甲', chats: [chat('/a'), chat('/b')] }]
  const at = await setup(source), groups = at.open()
  const dirs = async () => (await groups.groups())!.groups.map(group => group.dir)
  expect(await dirs()).toEqual(['/work/shop', '/a'])
  source[1]!.chats.unshift(chat('/b'), chat('/b'))
  expect(await dirs()).toEqual(['/work/shop', '/a'])
  const tree = join(at.home, 'shop/.trees/one')
  await mkdir(tree, { recursive: true })
  expect(await groups.registerProject(tree, '立项', '要求', {})).toBe('dir:' + tree)
  expect((await dirs()).at(-1)).toBe(tree)
})

it('几个群同时开工，存下来的一份都不少；从 Claude 左栏消失后仍保留项目和原来的对话', async () => {
  const at = await setup(), keys = ['cg-1', 'cg-2', 'cg-3', 'dir:' + at.dir]
  at.source.splice(0, at.source.length, ...keys.map(key => ({ key, name: key, chats: [{ dir: at.dir, hidden: false }] })))
  const groups = at.open()
  expect(await Promise.all(keys.map(key => groups.say(key, '在吗')))).toEqual(['ok', 'ok', 'ok', 'ok'])
  const saved = async () => JSON.parse(await readFile(join(at.home, 'store/groups.json'), 'utf8')) as Record<string, { session: string }>
  expect(Object.keys(await saved()).sort()).toEqual([...keys].sort())
  const key = keys[3]!, before = (await saved())[key]!.session
  at.source.pop()
  expect((await groups.groups())!.groups.find(group => group.key === key)?.sessions).toEqual([before])
  expect((await saved())[key]).toMatchObject({ session: before, models: {} })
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

it('过了退出等待期限登录检查才通过，不再启动 Claude', async () => {
  const at = await setup(), groups = at.open(Date.now, undefined, 50)
  const ready = await at.available(), gate = Promise.withResolvers<typeof ready>()
  at.available.mockReturnValueOnce(gate.promise)
  const saying = groups.say('cg-1', '一直干')
  await until(() => expect(at.available).toHaveBeenCalledTimes(2))
  await groups.shutdown()
  gate.resolve(ready)
  expect(await saying).toBe('failed')
  await expect(at.calls()).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await at.entry()).not.toHaveProperty('session')
})

it('只说了句话、后台任务还在运行时算正在做，群卡片、总看板、一天小结和进度答复一致', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '制作样稿')
  await until(async () => {
    const chat = (await groups.chat('cg-1'))!
    expect(chat.messages.at(-1)?.text).toBe('样稿正在制作')
    expect(chat.claude).toBeUndefined()
  })
  expect((await groups.chat('cg-1'))!.tasks[0]?.state).toBe('running')
  expect((await groups.board())!.items.map(item => item.kind)).toEqual(['running'])
  expect((await groups.recap())!.todo).toMatchObject([{ kind: 'running' }])
  await groups.say('cg-1', '进度如何')
  expect((await groups.chat('cg-1'))!.messages.at(-1)?.text).toContain('还在做')
})

it('已经总结过，后台还留着网页服务时仍算做完，四处一致', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '汇总样稿')
  await until(async () => {
    const chat = (await groups.chat('cg-1'))!
    expect(chat.messages.at(-1)?.kind).toBe('summary')
    expect(chat.claude).toBeUndefined()
  })
  expect(groups.count).toBe(1)
  expect((await groups.chat('cg-1'))!.tasks[0]?.state).toBe('done')
  expect((await groups.board())!.items.map(item => item.kind)).toEqual(['done'])
  expect((await groups.recap())!.todo).toEqual([])
  await groups.say('cg-1', '进度如何')
  expect((await groups.chat('cg-1'))!.messages.at(-1)?.text).toContain('已经做完了')
})

it('退出时没送到、留着补发的首项任务，重开后真补发出去才算下达，只发一次', async () => {
  const at = await setup(), id = '12345678-0000-4000-8000-000000000002', text = '先做样稿'
  const groups = at.open()
  await groups.say('cg-1', '先看看')
  await until(() => expect(groups.count).toBe(0))
  await groups.shutdown()
  const file = join(at.store, 'groups.json'), index = JSON.parse(await readFile(file, 'utf8'))
  index['cg-1'].interrupted = { at: Date.now(), runs: [], look: false, delivery: { offset: 0, inputs: [{ message: { id, at: Date.now(), from: 'me', kind: 'say', text }, words: text }] } }
  await writeFile(file, JSON.stringify(index))
  const next = at.open(), ready = await at.available()
  at.available.mockResolvedValue({ ...ready, state: { ...ready.state, available: false } } as never)
  expect(await next.say('cg-1', text, undefined, [], false, '', id)).not.toBe('ok')
  at.available.mockResolvedValue(ready)
  expect(await next.say('cg-1', text, undefined, [], false, '', id)).toBe('ok')
  expect(await next.say('cg-1', text, undefined, [], false, '', id)).toBe('ok')
  await until(async () => expect((await at.texts()).filter(row => row.includes(text))).toHaveLength(1))
  expect((await next.chat('cg-1'))!.messages.filter(m => m.id === id)).toHaveLength(1)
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
  expect(await groups.say('cg-1', '看看进度并修一下')).toBe('ok')
  await rm(wait)
  expect(await compact).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)).toEqual(['claude', 'say', '答：看看进度并修一下']))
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
  expect((await at.entry()).interrupted).toEqual({ at: expect.any(Number), look: false, runs: ['codex-worker/1'] })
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

it('项目没有单独指定时用默认总负责和界面模型，下一次开工就用上；跟着设置走时什么都不加', async () => {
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
    began: expect.any(Number), kind: 'failed',
    text: '「合并前自动跑测试」15 分钟没有进展，被自动停下了，已经改的文件留着。想接着做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/2', 's', { title: '大重构', state: 'failed', exitCode: 124, reason: 'time-limit' }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「大重构」运行时间太长，被自动停下了，已经改的文件留着。想接着做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('agy-worker/3', 's', { title: '写测试', state: 'failed', exitCode: 75, reason: 'handoff' }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「写测试」额度用完或需要换人接手，已经改的文件留着。想接着做或换个助手，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/4', 's', { title: '修接口', state: 'failed', exitCode: 1, reason: 'quota' }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「修接口」额度用完了，已经改的文件留着。等额度恢复或换个助手，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/5', 's', { title: '查日志', state: 'failed', exitCode: 1, reason: 'signed-out' }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「查日志」还没登录或登录已过期，已经改的文件留着。登录好后，在下面说一句就接着做。',
  })
  expect(formatRunMessage(run('agy-worker/6', 's', { title: '跑脚本', state: 'failed', exitCode: 1, reason: 'sandbox' }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「跑脚本」要做的操作没有权限，被拦下了，已经改的文件留着。想换个做法，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/7', 's', { title: '查文档', state: 'failed', exitCode: 1, reason: 'network' }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「查文档」网络超时没连上，已经改的文件留着。想重做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/8', 's', { title: '长任务', state: 'lost', reason: 'lost' }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「长任务」中途断了，没留下结束记录，已经改的文件留着。想重做或接着做，在下面说一句就行。',
  })
  expect(formatRunMessage(run('codex-worker/9', 's', { title: '改配置', state: 'failed', exitCode: 1 }))).toEqual({
    began: expect.any(Number), kind: 'failed',
    text: '「改配置」出错停下了。想重做或换个做法，在下面说一句就行。',
  })

  expect(formatRunMessage(run('codex-review/r2', 's', { role: 'review', title: '审查 shop', state: 'done', exitCode: 2 }), '挡上线：2\n')).toEqual({
    began: expect.any(Number), kind: 'report',
    text: '代码审查发现 2 处要改的问题。',
  })
  expect(formatRunMessage(run('codex-review/r3', 's', { role: 'review', title: '审查 shop', state: 'done', exitCode: 3 }), '挡上线：1\n')).toEqual({
    began: expect.any(Number), kind: 'ask',
    text: '「审查 shop」两轮后还剩 1 处问题，要你拍板。',
    options: ['继续修再审一轮', '按现在的上线'],
  })
  expect(formatRunMessage(run('codex-review/r3f', 's', { role: 'review', title: '审查 shop', state: 'failed', exitCode: 3 }), '没有计数行\n')).toEqual({
    began: expect.any(Number), kind: 'ask',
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
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '进度怎么样了？', query: true }])]).toEqual(['a1', 'a2'])
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '', files: [pic] }])]).toEqual(['a1'])
  expect([...openAsks([ask1, ask2, { id: 'm1', at: 3, from: 'me', kind: 'say', text: '看看截图', files: [pic] }])]).toEqual(['a1'])

  // 端到端：两道拍板未答时，问进度不关拍板，自己打字或发附件只关最近一道，群仍保持 waiting，更早那道仍可点选项。
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '两个问题')
  await until(async () => expect((await groups.chat('cg-1'))!.messages.filter(message => message.kind === 'ask')).toHaveLength(2))
  const [first, second] = (await groups.chat('cg-1'))!.messages.filter(message => message.kind === 'ask')
  expect(await groups.say('cg-1', '进度怎么样了？')).toBe('ok')
  expect([...openAsks((await groups.chat('cg-1'))!.messages)]).toEqual([first!.id, second!.id])
  expect(await groups.say('cg-1', '暂时别清空')).toBe('ok')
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
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { models: {}, dir: at.dir, session: '群里' } }))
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
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { models: {}, dir: at.dir } }))
  await writeFile(join(at.store, createHash('sha256').update('cg-1').digest('hex').slice(0, 24) + '.jsonl'),
    JSON.stringify({ id: '题', from: 'claude', kind: 'ask', at: Date.now() - 1000, text: '删除 `foo**bar` 和 _test_ 吗？', options: ['删除'] }) + '\n')
  const groups = at.open()
  expect(await groups.say('cg-1', '删除', '题')).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toContain('总指挥现在说：\n你问的这一条：\n删除 `foo**bar` 和 _test_ 吗？\n\n我选：删除'))
})

it('换新对话带交接时手打回复拍板也带上原题，不换新对话和只有授权题时不变', async () => {
  const now = Date.now()
  const question = '改用方案一绿色、方案二紫色，选哪个？'
  const bg: Partial<GroupMessage> = { id: 'bg', from: 'me', kind: 'say', text: '方案一蓝色、方案二红色。' + '背'.repeat(3000) }
  const ask: Partial<GroupMessage> = { id: 'ask-1', from: 'claude', kind: 'ask', text: question }

  // 丢了旧会话、新对话带交接时，手打回复普通拍板题也要带上原题原文。
  const lost = await setup()
  await history(lost, [bg, ask], now, 100)
  await rm(join(lost.project, '当前.jsonl'))
  const fresh = lost.open()
  expect(await fresh.say('cg-1', '按第二个做')).toBe('ok')
  await until(async () => expect(await lost.texts()).toHaveLength(1))
  const sent = (await lost.texts())[0]!
  expect(sent).toContain('总指挥现在说：\n你问的这一条：\n' + question + '\n\n我选：按第二个做')
  expect(sent).toContain('紫色')
  expect((await fresh.chat('cg-1'))!.messages.filter(m => m.from === 'me').at(-1)).toMatchObject({ text: '按第二个做' })
  expect((await fresh.chat('cg-1'))!.messages.filter(m => m.from === 'me').at(-1)?.answer).toBeUndefined()

  // 只有未答的 permit 授权题时，换新对话手打回复不拼原题。
  const onlyPermit = await setup()
  const permit: Partial<GroupMessage> = { id: 'p-1', from: 'claude', kind: 'ask', text: '允许执行命令吗？', permit: { tool: 'Bash', detail: 'rm -rf tmp' } }
  await history(onlyPermit, [bg, permit], now, 100)
  await rm(join(onlyPermit.project, '当前.jsonl'))
  const permitGroups = onlyPermit.open()
  expect(await permitGroups.say('cg-1', '按第二个做')).toBe('ok')
  await until(async () => expect(await onlyPermit.texts()).toHaveLength(1))
  expect((await onlyPermit.texts())[0]).toContain('总指挥现在说：\n按第二个做')
  expect((await onlyPermit.texts())[0]).not.toContain('你问的这一条：')

  // 不换新对话（接着旧会话继续）时，普通手打回复保持原样不加原题。
  const resumed = await setup()
  await history(resumed, [bg, ask], now, 100)
  const same = resumed.open()
  expect(await same.say('cg-1', '按第二个做')).toBe('ok')
  await until(async () => expect(await resumed.texts()).toHaveLength(1))
  expect((await resumed.calls())[0]!.args.slice(-2)).toEqual(['--resume', '当前'])
  expect((await resumed.texts())[0]).toBe('按第二个做')
})

async function history(at: Awaited<ReturnType<typeof setup>>, messages: Partial<GroupMessage>[], now: number, used = 120_000) {
  await mkdir(at.store, { recursive: true })
  await mkdir(at.project, { recursive: true })
  const key = createHash('sha256').update('cg-1').digest('hex').slice(0, 24)
  const data = messages.map((m, i) => JSON.stringify({ at: now - 1000 + i, id: String(i), from: 'claude', kind: 'say', text: '已答', ...m }))
  await writeFile(join(at.store, key + '.jsonl'), data.join('\n') + '\n')
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { models: {}, dir: at.dir, session: '当前', past: ['最早'] } }))
  await writeFile(join(at.project, '当前.jsonl'), JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: used } } }) + '\n')
}
const opening = { from: 'me', text: '改首页' } as const
const plan: Partial<GroupMessage> = { kind: 'plan', goal: '改快首页', text: '先查', tasks: [{ from: 'codex', text: '查慢在哪' }] }

it.each([
  [79_999, '完成', false], [80_000, '完成', true], [80_000, '未完', false], [120_000, '未完', true],
  [120_000, '旧段在跑', false], [120_000, '等拍板', false], [120_000, '点拍板', false],
] as const)('用量 %i，%s，换新为 %s', async (used, state, rotate) => {
  const at = await setup(), now = Date.now()
  await history(at, [opening, plan, ...state === '完成' ? [{ kind: 'summary' as const }] : state.endsWith('拍板') ? [{ kind: 'ask' as const, text: '是否继续？' }] : []], now, used)
  if (state === '旧段在跑') at.runs.push(run('在跑', '最早'))
  const groups = at.open()
  expect(await groups.say('cg-1', '继续', state === '点拍板' ? '2' : undefined)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const current = await at.session()
  expect(current !== '当前').toBe(rotate)
  expect((await at.entry()).past).toEqual(rotate ? ['最早', '当前'] : ['最早'])
  expect((await groups.groups())!.groups[0]!.sessions).toEqual([...(await at.entry()).past, current])
  expect((await at.calls())[0]!.args.slice(-2)).toEqual([rotate ? '--session-id' : '--resume', current])
  if (rotate) expect((await at.texts())[0]).toContain('总指挥现在说：\n继续')
  expect((await groups.chat('cg-1'))!.messages.filter(m => m.from === 'me').at(-1)?.text).toBe('继续')
})

it('歇着的进程到线正常退出，交接写进送达记录，中断重启原样补发', async () => {
  const at = await setup(), groups = at.open(Date.now, undefined, 2_000, 20_000)
  await writeFile(join(at.dir, '到线'), '')
  await groups.say('cg-1', '第一件')
  await until(() => expect(groups.count).toBe(0))
  const first = await at.session(), marker = join(at.dir, '暂停记录')
  await writeFile(marker, '')
  expect(await groups.say('cg-1', '第二件')).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  expect((await at.entry()).past).toEqual([first])
  const words = (await at.texts())[1]!
  expect(words).toContain('第一件')
  expect(words).toContain('总指挥现在说：\n第二件')
  await groups.shutdown()
  expect((await at.entry()).interrupted.delivery.inputs[0].words).toBe(words)
  await rm(marker)
  const next = at.open()
  await next.resume()
  await until(async () => expect((await at.texts())[2]).toBe(words))
  expect((await next.chat('cg-1'))!.messages.filter(m => m.from === 'me').map(m => m.text)).toEqual(['第一件', '第二件'])
})

it('换段启动失败仍用原编号，保留更早的会话', async () => {
  const at = await setup(), groups = at.open()
  await history(at, [opening, plan], Date.now())
  const cli = await at.available()
  at.available.mockResolvedValueOnce({ ...cli, state: { agent: 'claude', available: false, problem: 'signed-out' } })
  expect(await groups.say('cg-1', '继续')).toBe('signed-out')
  at.available.mockResolvedValueOnce({ ...cli, binary: { ...cli.binary, path: join(at.home, '不存在') } })
  expect(await groups.say('cg-1', '继续')).toBe('failed')
  expect(await at.entry()).toMatchObject({ session: '当前', past: ['最早'] })
  expect((await groups.groups())!.groups[0]!.sessions).toEqual(['最早', '当前'])
})

it('旧会话晚交回仍在群内，按派出时间归到旧事，审查拍板不重复上看板', async () => {
  const at = await setup()
  let now = Date.now()
  await history(at, [opening, plan, { kind: 'summary', at: now - 500 }, { from: 'me', text: '第二件', at: now - 300 }], now)
  const old = run('迟到', '最早', { startedAt: now - 900, dir: '/另一个项目' })
  at.runs.push(old)
  const groups = at.open(() => now)
  expect((await groups.groups())!.groups[0]!.busy).toBe(true)
  expect(await groups.chat('cg-1')).toMatchObject({ runs: [{ id: old.id }], outside: [] })
  old.state = 'done'
  old.endedAt = now
  at.runs.push(run('审查', '最早', { role: 'review', state: 'done', exitCode: 3, endedAt: now, startedAt: now - 900 }))
  now += 2000
  const chat = (await groups.chat('cg-1'))!
  expect(chat.messages.find(m => m.run === old.id)).toMatchObject({ kind: 'report', began: old.startedAt })
  expect(chat.tasks[1]!.blocked?.text).toContain('两轮')
  expect(chat.outside).toEqual([])
  const items = (await groups.board())!.items
  expect(items.some(item => item.outside || item.kind === 'blocked')).toBe(false)
  expect(items.filter(item => item.kind === 'ask')).toHaveLength(1)
})

it('问进度只在有事时本地答，不动拍板，带附件、点选项和追加要求都送给 Claude', async () => {
  const at = await setup(), now = Date.now()
  await history(at, [opening, plan, { kind: 'ask', text: '可以上线吗？' }], now)
  at.runs.push(run('检查', '最早', { startedAt: now - 500 }))
  const groups = at.open()
  for (const q of ['进度怎么样了', '进度如何', '现在什么进度', '到哪一步了', '做到哪了', '有结果了吗', '有结果么', '做完了吗', '好了吗', '还在跑吗', ' 怎么样 了？']) {
    expect(await groups.say('cg-1', q)).toBe('ok')
  }
  const chat = (await groups.chat('cg-1'))!
  expect(chat.messages.slice(-2)).toMatchObject([{ query: true }, { kind: 'status', from: 'claude', text: expect.stringMatching(/改快首页.*Codex.*正在做.*可以上线.*动静/u) }])
  expect([...openAsks(chat.messages)]).toEqual(['2'])
  expect(chat.tasks).toHaveLength(1)
  expect(at.available).not.toHaveBeenCalled()
  expect(at.notify).not.toHaveBeenCalled()
  expect(await groups.say('cg-1', '好了吗', '2')).toBe('ok')
  const file = await groups.attach('cg-1', { name: '图.png', bytes: PNG_HEAD })
  if (typeof file === 'string') throw new Error(file)
  await groups.say('cg-1', '进度如何', undefined, [file.id])
  for (const text of ['继续', '看看进度并修一下', '好']) await groups.say('cg-1', text)
  await until(async () => expect((await at.texts()).slice(-3)).toEqual(['继续', '看看进度并修一下', '好']))
  expect(await at.texts()).toHaveLength(5)
  const empty = await setup()
  expect(await empty.open().say('cg-1', '进度如何')).toBe('ok')
  expect(empty.available).toHaveBeenCalledOnce()
})

it('交接有顺序和篇幅上限，最新 1500 字、目标和长期要求优先留下', () => {
  const messages: GroupMessage[] = []
  const line = (m: Partial<GroupMessage>) => messages.push({ id: String(messages.length), at: messages.length, kind: 'say', from: 'claude', text: '', ...m })
  for (let i = 1; i <= 13; i++) line({ kind: 'note', text: '长期第' + i + '条' })
  line(opening)
  line(plan)
  line({ kind: 'ask', text: '要改吗？后面不抄。' })
  line({ from: 'me', text: '改吧' })
  line({ from: 'codex', kind: 'report', text: '查完了', results: [{ name: '图', target: '/tmp/图', kind: 'file' }] })
  line({ kind: 'failed', text: '没登录' })
  const make = () => handoff(messages, { historyPath: '/群记录', dir: '/项目' })
  expect(make()).not.toContain('长期第1条')
  expect(make()).toMatch(/长期第13条.*要改吗？ → 改吧.*目标：改快首页.*改首页.*改吧.*查慢在哪.*查完了.*卡在：没登录.*\/tmp\/图.*\/群记录/su)
  line({ from: 'me', text: '旧'.repeat(7000) })
  const latest = '🐳'.repeat(1500)
  line({ from: 'me', text: latest })
  const text = make()
  expect(Array.from(text).length).toBeLessThanOrEqual(3000)
  for (const s of ['以前同意过的事不等于这次也同意，要拍板的动作照样先问', '是接着做上一件时，【分工】的目标照抄上一件的目标', '改快首页', '长期第13条', latest]) expect(text).toContain(s)
})

it('交接里的拍板原题原样保留特殊字符，超长只截到 200 字', () => {
  const messages: GroupMessage[] = []
  const line = (m: Partial<GroupMessage>) => messages.push({ id: String(messages.length), at: messages.length, kind: 'say', from: 'claude', text: '', ...m })
  line(opening)
  line({ kind: 'ask', text: '变量名用 APP_ID 吗？后面说明不抄。' })
  line({ from: 'me', text: '用 APP_ID' })
  line({ kind: 'ask', text: '保留 data.db~ 吗？\n第二行不抄' })
  line({ from: 'me', text: '保留' })
  const longQuestion = '配置 `FOO_BAR` 和 *baz*~1 ' + '长'.repeat(240)
  line({ kind: 'ask', text: longQuestion })
  line({ from: 'me', text: '行' })
  const text = handoff(messages, { historyPath: '/群记录', dir: '/项目' })
  expect(text).toContain('拍板：变量名用 APP_ID 吗？ → 用 APP_ID')
  expect(text).toContain('拍板：保留 data.db~ 吗？ → 保留')
  expect(text).not.toContain('后面说明不抄')
  expect(text).not.toContain('第二行不抄')
  const clipped = Array.from(longQuestion).slice(0, 199).join('') + '…'
  expect(text).toContain('拍板：' + clipped + ' → 行')
})

it('交接篇幅不够时不挤掉总指挥的改口，截断标明略去并让低优先级先让位', () => {
  const messages: GroupMessage[] = []
  const line = (m: Partial<GroupMessage>) => messages.push({ id: String(messages.length), at: messages.length, kind: 'say', from: 'claude', text: '', ...m })
  // 前一件已做完，用来验证低优先级行先让位。
  line({ from: 'me', text: '先整理旧表' })
  line({ kind: 'plan', goal: '整理旧表', text: '先看' })
  line({ kind: 'summary', text: '旧表已经整理完了。' })
  // 当前这件事：三句改口，加上低优先级的分工、汇报、成果。
  line({ from: 'me', text: '导出全部字段' })
  line({ kind: 'plan', goal: '导出报表', text: '按表头导出', tasks: [{ from: 'codex', text: '写导出脚本' }] })
  line({ from: 'codex', kind: 'report', text: '初版写好了', results: [{ name: '报表', target: '/tmp/report.csv', kind: 'file' }] })
  line({ from: 'me', text: '改口，只要名称和数量，示例：' + '例'.repeat(3000) })
  line({ from: 'me', text: '文件名用 report.csv' })
  const text = handoff(messages, { historyPath: '/群记录', dir: '/项目' })
  expect(Array.from(text).length).toBeLessThanOrEqual(3000)
  expect(text).toContain('总指挥：导出全部字段')
  expect(text).toContain('总指挥：改口，只要名称和数量，示例：')
  expect(text).toContain('…（后面略，原文见群记录）')
  expect(text).toContain('总指挥：文件名用 report.csv')
  // 低优先级行让位。
  expect(text).not.toContain('已做完：整理旧表')
  expect(text).not.toContain('成果：报表')
  expect(text).not.toContain('项目目录：/项目')

  // 「只看不改」的长话同样至少保留开头并带截断标记。
  const lookMessages: GroupMessage[] = []
  const addLook = (m: Partial<GroupMessage>) => lookMessages.push({ id: String(lookMessages.length), at: lookMessages.length, kind: 'say', from: 'claude', text: '', ...m })
  addLook({ from: 'me', look: true, text: '先排查日志' })
  addLook({ from: 'me', look: true, text: '改口，只查超时接口，样例：' + '查'.repeat(3000) })
  addLook({ from: 'me', look: true, text: '只看别改代码' })
  const lookText = handoff(lookMessages, { historyPath: '/群记录', dir: '/项目' })
  expect(Array.from(lookText).length).toBeLessThanOrEqual(3000)
  expect(lookText).toContain('总指挥（只看不改）：先排查日志')
  expect(lookText).toContain('总指挥（只看不改）：改口，只查超时接口，样例：')
  expect(lookText).toContain('…（后面略，原文见群记录）')
  expect(lookText).toContain('总指挥（只看不改）：只看别改代码')
})

it('交接最新一句去掉 1500 字上限，总长装得下时 2000 字全文保留，超出才截断', () => {
  const messages: GroupMessage[] = []
  const line = (m: Partial<GroupMessage>) => messages.push({ id: String(messages.length), at: messages.length, kind: 'say', from: 'claude', text: '', ...m })
  const tail = '末尾要求：必须校验签名并输出汇总'
  const full = '详'.repeat(2000 - Array.from(tail).length) + tail
  expect(Array.from(full).length).toBe(2000)
  line({ from: 'me', text: full })
  const keptAll = handoff(messages, { historyPath: '/群记录', dir: '/项目' })
  expect(Array.from(keptAll).length).toBeLessThanOrEqual(3000)
  expect(keptAll).toContain('总指挥：' + full)
  expect(keptAll).toContain(tail)
  expect(keptAll).not.toContain('…（后面略，原文见群记录）')

  // 最新一句超出总篇幅上限时截断并带提示，同时不挤掉前面说过的短话。
  const overMessages: GroupMessage[] = [
    { id: '0', at: 0, kind: 'say', from: 'me', text: '先保留旧配置' },
    { id: '1', at: 1, kind: 'say', from: 'me', text: '详细清单：' + '项'.repeat(3500) },
  ]
  const clipped = handoff(overMessages, { historyPath: '/群记录', dir: '/项目' })
  expect(Array.from(clipped).length).toBeLessThanOrEqual(3000)
  expect(clipped).toContain('总指挥：先保留旧配置')
  expect(clipped).toContain('总指挥：详细清单：')
  expect(clipped).toContain('…（后面略，原文见群记录）')
})

it('目标、记下、汇报和总结的成果单独提取，避免把危险链接和相对路径留在正文', () => {
  const lines = ['【分工】目标：改首页', '先查', '- Codex：查慢在哪', '【记下】只用中文', '【汇报】看这里',
    '- **成果**：图 | /tmp/a.png', '成果：错 | javascript:alert(1)', '成果：错 | a.html', '成果：错 | http://localhost.other/',
    '成果：错 | http://localhost@other.com/', '成果：错 | http://example.org', '成果：错 | http://127.1',
    '成果：演示 | http://127.0.0.1:8000/', '成果：本机 | http://localhost:8080', '成果：网页 | https://example.org',
    '【总结】好了', ...Array.from({ length: 8 }, (_, i) => '成果：文档 | /文件' + i)]
  const parsed = parseSpeech(lines.join('\n'))
  expect(parsed[0]).toEqual({ ...plan, goal: '改首页' })
  expect(parsed[1]).toEqual({ kind: 'note', text: '只用中文' })
  expect(parsed[2]!.text).toBe('看这里')
  expect(parsed[2]!.results?.map(r => r.target)).toEqual(['/tmp/a.png', 'http://127.0.0.1:8000/', 'http://localhost:8080', 'https://example.org'])
  expect(parsed[3]).toMatchObject({ text: '好了', results: Array.from({ length: 5 }, (_, i) => ({ kind: 'file', target: '/文件' + i })) })
})

it('成果只认记录里的目标，重新核验网址，链接文件和脚本只在访达指出', async () => {
  const at = await setup(), groups = at.open()
  const pdf = join(at.dir, '资料.PDF'), link = join(at.dir, '链接.pdf'), script = join(at.dir, '程序.sh')
  await writeFile(pdf, '')
  await symlink(pdf, link)
  await writeFile(script, '')
  await history(at, [{ kind: 'report', results: [pdf, link, script, 'http://localhost.evil/', 'https://example.org'].map((target, i) => ({ kind: i < 3 ? 'file' : 'link', name: '文档', target })) }], Date.now())
  for (const id of ['其它', pdf, 'https://example.org']) expect(await groups.openResult('cg-1', id, 0)).toBe(false)
  expect(await groups.openResult('其它', '0', 0)).toBe(false)
  for (const i of [-1, 0.5, 3, 5]) expect(await groups.openResult('cg-1', '0', i)).toBe(false)
  for (const i of [0, 1, 2, 4]) expect(await groups.openResult('cg-1', '0', i)).toBe(true)
  expect(at.openExternal.mock.calls).toEqual([['https://example.org']])
  expect(at.openPath.mock.calls).toEqual([[pdf]])
  expect(at.showItemInFolder.mock.calls).toEqual([[link], [script]])
  await rm(pdf)
  expect(await groups.openResult('cg-1', '0', 0)).toBe(false)
})

it('工作线程按事汇总三家，跨段和子代理去重，续接算差额，群外只进当天，超线不重复也不补发旧事', async () => {
  const at = await setup(), start = new Date(2026, 11, 18, 12).getTime()
  let now = start
  await history(at, [{ ...opening, at: start - 10_000 }, { kind: 'summary', at: start - 6000 },
    { from: 'me', text: '第二件', at: start - 5000 }], now)
  const json = (rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
  const reply = (id: string, timestamp: number, input_tokens: number) => ({ type: 'assistant', timestamp, message: { id,
    usage: { input_tokens, cache_read_input_tokens: 5, cache_creation_input_tokens: 3, output_tokens: 2 } } })
  const old = reply('旧', start - 9000, 21_000_000)
  await writeFile(join(at.project, '最早.jsonl'), json([old, reply('昨天', start - 86_400_000, 555)]))
  const current = join(at.project, '当前.jsonl')
  await writeFile(current, json([old, reply('新', start - 4000, 30), reply('新', start - 4000, 40)]))
  const sub = join(at.project, '当前/subagents')
  await mkdir(sub, { recursive: true })
  await writeFile(join(sub, 'agent-1.jsonl'), json([old, reply('子', start - 2000, 20)]))

  const thread = '66666666-6666-4666-8666-666666666667'
  const day = join(at.home, 'agent-tools/codex-home/sessions/2026/12/18')
  await mkdir(day, { recursive: true })
  await mkdir(join(at.home, 'bin'))
  await writeFile(join(at.home, 'bin/codex-worker'), '')
  const count = (seconds: number, total_tokens: number) => ({ timestamp: new Date(start + seconds * 1000).toISOString(),
    type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens } } } })
  await writeFile(join(day, 'rollout-date-' + thread + '.jsonl'), json([count(-11, 1000), count(-4, 1200), count(-3, 1200), count(-1, 1250)]))
  const create = async (pid: number, script: string, session: string, from: number, to: number, events: object[]) => {
    const dir = join(at.home, 'agent-tools/runs', script, '20261218-115955-' + pid)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'dispatch.json'), JSON.stringify({ pid, script, session, startedAt: start / 1000 + from, dir: at.dir }))
    await writeFile(join(dir, 'exit'), '0 ' + (start / 1000 + to))
    await writeFile(join(dir, 'events.jsonl'), json(events))
  }
  const codex = [{ type: 'thread.started', thread_id: thread }, { type: 'turn.completed', usage: { input_tokens: 1200 } }]
  await create(100, 'codex-worker', '最早', -8, -4, codex)
  await create(101, 'codex-worker', '当前', -3, -1, codex)
  const step = (step_id: number, input_tokens: number) => ({ step_update: { step_id, usage: { input_tokens, cache_read_tokens: 10, output_tokens: 2 } } })
  await create(102, 'agy-worker', '当前', -4, -1, [step(1, 20), step(1, 20), step(2, 40)])
  await create(103, 'agy-worker', '群外', -4, -1, [step(3, 10_000_000)])
  await create(104, 'agy-ask-read', '当前', -4, -1, [step(4, 999)])
  const dispatch = new Dispatch({ home: at.home, now: () => now, inspectProcesses: async () => new Map() })
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  const scan = vi.spyOn(reader, 'group')
  const open = () => at.open(() => now, dispatch, 2000, 60, reader)
  const groups = open()
  expect((await groups.chat('cg-1'))!.today).toBeUndefined()
  await until(async () => expect((await groups.chat('cg-1'))!.today).toEqual({ claude: 21_000_090, codex: 250, antigravity: 10_000_096 }))
  expect((await groups.chat('cg-1'))!.tasks.map(task => task.tokens)).toEqual([
    { claude: 80, codex: 50, antigravity: 84 }, { claude: 21_000_010, codex: 200 }])
  expect(at.notify).not.toHaveBeenCalled()
  await appendFile(current, json([reply('越线', start + 1000, 21_000_000)]))
  now += 29_999
  await groups.chat('cg-1')
  expect(scan).toHaveBeenCalledOnce()
  now++
  await groups.chat('cg-1')
  await until(() => expect(at.notify).toHaveBeenCalledTimes(2))
  expect(at.notify.mock.calls.map(call => call[2].over)).toEqual(['task:2', 'day:2026-12-18'])
  expect(at.notify.mock.calls[0]![2].text).toContain('2100 万 token')
  await groups.shutdown()
  const again = open()
  await until(async () => expect((await again.chat('cg-1'))!.today?.claude).toBe(42_000_100))
  expect(at.notify).toHaveBeenCalledTimes(2)
  expect((await again.chat('cg-1'))!.messages.filter(m => m.over)).toHaveLength(2)
  now += 86_400_000
  expect((await again.chat('cg-1'))!.today).toBeUndefined()
  await until(async () => expect((await again.chat('cg-1'))!.today).toEqual({}))
  expect((await again.chat('cg-1'))!.tasks[0]!.tokens?.claude).toBe(21_000_090)
  // 派活记录和旧对话日志被清掉以后，算过的数还在。
  const before = (await again.chat('cg-1'))!.tasks.map(task => task.tokens)
  await again.shutdown()
  await rm(join(at.home, 'agent-tools/runs'), { recursive: true })
  await rm(join(at.project, '最早.jsonl'))
  const later = open()
  await until(async () => expect((await later.chat('cg-1'))!.today).toBeDefined())
  // 剩下的日志又有新用量，要加在存下的数上面。
  await appendFile(current, json([reply('清理之后', now, 90)]))
  now += 30_000
  await until(async () => expect((await later.chat('cg-1'))!.tasks[0]!.tokens?.claude).toBe(before[0]!.claude! + 100))
  before[0]!.claude! += 100
  expect((await later.chat('cg-1'))!.tasks.map(task => task.tokens)).toEqual(before)
})

it('没有打开聊天页也随派活检查用量，群清单保留最后一条提醒，看板不列记下和提醒', async () => {
  const at = await setup(), now = Date.now()
  await history(at, [opening, plan, { kind: 'note', text: '以后都这样' }], now)
  at.runs.push(run('在跑', '当前', { startedAt: now - 200, lastAt: now }))
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  vi.spyOn(reader, 'group').mockResolvedValue({ sources: new Map(), tasks: new Map([['0', { codex: 21_000_000 }]]), last: new Map(), lastAt: 0, today: { codex: 21_000_000 } })
  const groups = at.open(() => now, undefined, 2000, 60, reader)
  await groups.groups()
  await until(() => expect(at.notify).toHaveBeenCalledOnce())
  expect((await groups.groups())!.groups[0]!.last).toMatchObject({ kind: 'status', over: 'task:0' })
  expect((await groups.board())!.items.map(i => i.kind)).toEqual(['running'])
})

it('监控台关着时做完的活，重启后不打开聊天页也会检查用量', async () => {
  const at = await setup(), now = Date.now()
  await history(at, [opening, plan], now - 60_000)
  await writeFile(join(at.store, 'usage-since'), String(now - 50_000))
  at.runs.push(run('关着时做完', '当前', { state: 'done', startedAt: now - 40_000, endedAt: now - 20_000, lastAt: now - 20_000 }))
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  const scan = vi.spyOn(reader, 'group').mockResolvedValue(undefined)
  const groups = at.open(() => now, undefined, 2000, 60, reader)
  await groups.groups()
  await until(() => expect(scan).toHaveBeenCalledOnce())
})

const lookTag = '（这句选的是「只看不改」：只查只答，什么都不改。）\n\n', doTag = '（这句选的是「动手做」：可以改了。）\n\n'
const mine = async (groups: Groups) => (await groups.chat('cg-1'))!.messages.filter(m => m.from === 'me')
const use = (tool_name: string, tool_input: object) => '动手：' + JSON.stringify({ tool_name, tool_input })

it('只看时 Claude 和子 Agent 动手前先问：改文件拦下，命令进沙箱；干到一半换选择立刻按新的来', async () => {
  const at = await setup(), groups = at.open()
  const answered = async () => (await at.said(groups)).filter(([from]) => from === 'claude').map(item => JSON.parse(item[2]!.slice(2)).hookSpecificOutput)
  await groups.say('cg-1', use('Write', { file_path: 'a' }), undefined, undefined, true)
  await until(async () => expect((await answered()).at(-1)).toMatchObject({ permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('只看不改') }))
  await groups.say('cg-1', use('Bash', { command: 'touch a' }), undefined, undefined, true)
  await until(async () => expect((await answered()).at(-1)).toEqual({ hookEventName: 'PreToolUse', updatedInput: { command: 'touch a\n# agent-monitor-look' } }))
  await groups.say('cg-1', use('Write', { file_path: 'a' }), undefined, undefined, false)
  await until(async () => expect(await answered()).toHaveLength(3))
  expect((await answered()).at(-1)).toMatchObject({ permissionDecisionReason: expect.stringContaining('请先发【标准】') })
  expect((await mine(groups)).map(m => m.look)).toEqual([true, true, undefined])
  expect((await at.texts()).map(text => text.split('动手：')[0])).toEqual([lookTag, lookTag, doTag])
})

it('记住上次自己选的；问进度不算，点拍板选项照问那一题时的来，也不改输入框旁的选择', async () => {
  const at = await setup(), groups = at.open()
  const info = async () => (await groups.groups())!.groups[0]!
  await groups.say('cg-1', '问我', undefined, undefined, true)
  await until(async () => expect(await info()).toMatchObject({ waiting: true, look: true }))
  const ask = (await info()).last!
  expect((await groups.board())!.items.find(item => item.kind === 'ask')!.look).toBe(true)
  await groups.say('cg-1', '现在什么进度', undefined, undefined, false)
  expect((await mine(groups)).at(-1)).toMatchObject({ query: true })
  expect((await info()).look).toBe(true)
  await groups.say('cg-1', '两个问题', ask.id, undefined, false)
  expect((await mine(groups)).at(-1)).toMatchObject({ answer: ask.id, look: true })
  await groups.say('cg-1', '改吧', undefined, undefined, false)
  expect(await info()).not.toHaveProperty('look')
  await groups.say('cg-1', '再改', undefined, undefined, false)
  await until(async () => expect((await at.texts()).slice(-2)).toEqual([doTag + '改吧', '再改']))
})

it('Claude 没答应先问就不把只看的话交给它，群里不留这一句；动手做照常', async () => {
  const at = await setup(), groups = at.open()
  await writeFile(join(at.dir, '不先问'), '')
  expect(await groups.say('cg-1', '查一下', undefined, undefined, true)).toBe('failed')
  expect(await mine(groups)).toEqual([])
})

it('只看的话重启补发不丢选择；补发前换成动手做也说清', async () => {
  const at = await setup(), groups = at.open(), marker = join(at.dir, '暂停记录')
  await writeFile(marker, '')
  await groups.say('cg-1', use('Edit', {}), undefined, undefined, true)
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await groups.shutdown()
  expect((await at.entry()).interrupted.delivery.inputs[0].message.look).toBe(true)
  await rm(marker)
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.said(again)).at(-1)![2]).toContain('"deny"'))
  expect((await at.texts())[1]).toBe((await at.texts())[0])
  expect((await mine(again)).map(m => m.look)).toEqual([true])
  await again.say('cg-1', '改吧', undefined, undefined, false)
  await until(async () => expect((await at.texts()).at(-1)).toBe(doTag + '改吧'))
})

it('换新对话时交接写明哪句是只看，旧记录没有这一项照样打开、当作动手做', async () => {
  const at = await setup()
  await history(at, [{ ...opening, look: true }, plan], Date.now())
  const groups = at.open()
  expect(await groups.say('cg-1', '接着查', undefined, undefined, true)).toBe('ok')
  await until(async () => expect((await at.texts())[0]).toContain('总指挥（只看不改）：改首页'))
  expect((await at.texts())[0]).toContain('总指挥现在说：\n' + lookTag + '接着查')
  const old = await setup()
  await history(old, [opening, plan], Date.now(), 100)
  const before = old.open()
  expect((await before.groups())!.groups[0]).not.toHaveProperty('look')
  await before.say('cg-1', '继续')
  await until(async () => expect(await old.texts()).toEqual(['继续']))
})

it('只看时派的子 Agent 换成动手做以后仍然只看，新派的照新的来', async () => {
  const at = await setup(), groups = at.open()
  const edit = (agent_id: string) => '动手：' + JSON.stringify({ tool_name: 'Edit', tool_input: {}, agent_id })
  const last = async (n: number) => { await until(async () => expect((await at.said(groups)).filter(([from]) => from === 'claude')).toHaveLength(n)); return (await at.said(groups)).at(-1)![2] }
  await groups.say('cg-1', edit('旧'), undefined, undefined, true)
  expect(await last(1)).toContain('deny')
  await groups.say('cg-1', '动手：' + JSON.stringify({ hook_event_name: 'SubagentStart', agent_id: '没动过' }), undefined, undefined, true)
  expect(await last(2)).toBe('答：{}')
  await groups.say('cg-1', edit('旧'))
  expect(await last(3)).toContain('deny')
  await groups.say('cg-1', edit('没动过'))
  expect(await last(4)).toContain('deny')
  await groups.say('cg-1', '动手：' + JSON.stringify({ tool_name: 'Agent', tool_input: {}, agent_id: '旧' }))
  expect(await last(5)).toContain('deny')
  await groups.say('cg-1', edit('新'))
  expect(await last(6)).toContain('请先发【标准】')
})

it('干到一半换成动手做，Claude 读到这句之前仍然只看', async () => {
  const at = await setup(), groups = at.open(), unread = join(at.dir, '没读到')
  const last = async (n: number) => { await until(async () => expect((await at.said(groups)).filter(([from]) => from === 'claude')).toHaveLength(n)); return (await at.said(groups)).at(-1)![2] }
  await groups.say('cg-1', '一直干', undefined, undefined, true)
  await writeFile(unread, '')
  await groups.say('cg-1', use('Edit', {}))
  expect(await last(1)).toContain('deny')
  await groups.say('cg-1', '一直干', undefined, undefined, true)
  await rm(unread)
  await groups.say('cg-1', use('Edit', {}))
  expect(await last(2)).toContain('请先发【标准】')
})

it('等 Claude 答应时就退出，只看的话留着重启补发；没补成又退出也不丢', async () => {
  const at = await setup(), slow = join(at.dir, '慢答应')
  await writeFile(slow, '')
  const groups = at.open(Date.now, undefined, 300)
  void groups.say('cg-1', '查一下', undefined, undefined, true)
  await until(async () => expect((await groups.groups())!.groups[0]!.busy).toBe(true))
  await until(async () => expect(await at.calls()).toHaveLength(1))
  await groups.shutdown()
  const kept = async () => (await at.entry()).interrupted
  expect(await kept()).toMatchObject({ look: true, delivery: { inputs: [{ message: { text: '查一下', look: true } }] } })
  const session = await at.session()
  at.runs.push(run('codex-worker/1', session))
  const again = at.open(Date.now, undefined, 300)
  void again.resume()
  await until(async () => expect(await at.calls()).toHaveLength(2))
  await again.shutdown()
  expect((await kept()).delivery.inputs.map((input: { message: GroupMessage }) => input.message.text)).toEqual(['查一下'])
  await rm(slow)
  const last = at.open()
  await last.resume()
  await until(async () => expect(await at.texts()).toEqual([lookTag + '查一下']))
  expect((await mine(last)).map(m => m.look)).toEqual([true])
})

it('群记录没存上时，重启仍按中断记录里的只看来', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干', undefined, undefined, true)
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await groups.shutdown()
  await rm(join(at.store, createHash('sha256').update('cg-1').digest('hex').slice(0, 24) + '.jsonl'))
  expect((await at.entry()).interrupted.look).toBe(true)
  const again = at.open()
  await again.resume()
  expect((again as unknown as { live: Map<string, { look: boolean }> }).live.get('cg-1')!.look).toBe(true)
})

const permission = (request_id: string, input: object = { command: '检查项目' }, tool_name = 'Bash', agent_id?: string) => ({
  type: 'control_request', request_id, request: { subtype: 'can_use_tool', tool_name, input, agent_id,
    description: '**查清原因**', blocked_path: '项目外', permission_suggestions: [{ type: '记住' }], tool_use_id: '一步' },
})
const events = (...rows: unknown[]) => '事件：' + JSON.stringify(rows)
const replies = async (dir: string) => (await readFile(join(dir, '答复'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
async function permits(groups: Groups, count = 1) {
  const list = async () => (await groups.chat('cg-1'))!.messages.filter(m => m.permit)
  await until(async () => expect(await list()).toHaveLength(count))
  return list()
}

it('两步各自等拍板，只允许点中的一步，按原输入回复，不记住也不交接', async () => {
  const at = await setup(), groups = at.open()
  const input = { command: '查\u202e\u200b\u0001\n完整原文', run_in_background: true, dangerouslyDisableSandbox: true }
  await groups.say('cg-1', events('【分工】先检查', permission('甲', input), permission('乙', { file_path: '位置', content: '全文' }, 'Write')))
  const [a, b] = await permits(groups, 2)
  expect((await at.said(groups)).map(m => m[1])).toEqual(['say', 'plan', 'ask', 'ask'])
  expect(a!.permit!.detail).toMatch(/^命令：\n    查.*202E.*200B.*0001.*\n    完整原文\n放到后台跑：true\n不受沙箱限制：true$/su)
  expect(a!.permit!.detail).not.toMatch(/[\u202e\u200b\u0001]/u)
  expect(a!.text).toContain('它说是为了：**查清原因')
  expect(b!.permit!.detail).toMatch(/位置.*全文/su)
  expect((await groups.board())!.items[0]).toMatchObject({ kind: 'ask', permit: expect.any(Object), options: ['允许这一次', '不允许'] })
  expect(at.notify).toHaveBeenCalledTimes(2)
  expect(at.onAsks.mock.lastCall![0]).toHaveLength(2)
  expect(await groups.compact('cg-1')).toBe('busy')
  await mkdir(join(at.home, '另一个'))
  const other = await groups.registerProject(join(at.home, '另一个'), '立项', '要求', {})
  expect(await groups.say(other, '允许这一次', a!.id)).toBe('failed')
  expect(await groups.say('cg-1', '不允许', b!.id)).toBe('ok')
  expect(await Promise.all([groups.say('cg-1', '允许这一次', a!.id), groups.say('cg-1', '允许这一次', a!.id)])).toEqual(['ok', 'failed'])
  await until(async () => expect(await replies(at.dir)).toEqual([
    { subtype: 'success', request_id: '乙', response: { behavior: 'deny', message: expect.any(String) } },
    { subtype: 'success', request_id: '甲', response: { behavior: 'allow', updatedInput: input } },
  ]))
  expect(await at.texts()).toHaveLength(1)
  const messages = (await groups.chat('cg-1'))!.messages
  expect(messages.slice(-2)).toMatchObject([{ answer: b!.id, text: '不允许' }, { answer: a!.id, text: '允许这一次' }])
  // 点允许不算新的要求，任务卡上仍是原话。
  expect((await groups.chat('cg-1'))!.tasks[0]!.latest?.text).not.toBe('允许这一次')
  expect(handoff(messages, { dir: at.dir })).not.toMatch(/拍板：|允许这一次|不允许/u)
  expect(at.onAsks.mock.lastCall![0]).toEqual([])
})

it.each(['允许这一次 ', ' ', '其他', '写入异常', '自己打字', '切到只看', '撤回', '都停下', '退出', '进程关闭', '写入失败'])('单次权限失效后再点也不会执行，%s', async how => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', events(permission('甲')))
  const [ask] = await permits(groups)
  if (how === '都停下') await groups.halt('cg-1')
  else if (how === '退出') await groups.shutdown()
  else if (how === '进程关闭') claude(groups).kill()
  else if (how === '撤回') claude(groups).stdout.emit('data', '{"type":"control_cancel_request","request_id":"甲"}\n')
  else if (how === '自己打字' || how === '切到只看') {
    expect(await groups.say('cg-1', '允许这一次', undefined, undefined, how === '切到只看')).toBe('ok')
    await until(async () => expect((await at.texts())[1]).toContain('允许这一次'))
  } else {
    if (how === '写入失败') claude(groups).stdin.destroy()
    if (how === '写入异常') vi.spyOn(claude(groups).stdin, 'write').mockImplementationOnce(() => { throw Error('写不进去') })
    expect(await groups.say('cg-1', how.startsWith('写入') ? '允许这一次' : how, ask!.id)).toBe('failed')
  }
  await until(async () => expect((await groups.chat('cg-1'))!.messages.some(m => m.expired === ask!.id)).toBe(true))
  expect(at.onAsks.mock.lastCall![0]).toEqual([])
  expect(await groups.say('cg-1', '允许这一次', ask!.id)).toBe('failed')
  expect((await groups.groups())!.groups[0]!.waiting).toBe(false)
  expect((await groups.board())!.items.some(m => m.kind === 'ask')).toBe(false)
  expect((await groups.chat('cg-1'))!.messages.some(m => m.answer === ask!.id)).toBe(false)
  if (['允许这一次 ', ' ', '其他', '自己打字', '切到只看'].includes(how)) {
    await until(async () => expect(await replies(at.dir)).toMatchObject([{ request_id: '甲', response: { behavior: 'deny' } }]))
  }
})

it.each(['点到时', '启动时'])('上次意外退出留下的权限在%s失效，普通问题仍可答', async when => {
  const at = await setup(), groups = at.open()
  await history(at, [opening, { kind: 'ask', text: '普通问题' }, { kind: 'ask', permit: { tool: 'Edit', detail: '内容' } }], Date.now())
  if (when === '启动时') await groups.resume()
  expect(await groups.say('cg-1', '允许这一次', '2')).toBe('failed')
  const messages = (await groups.chat('cg-1'))!.messages
  expect(messages.filter(m => m.expired === '2')).toHaveLength(1)
  expect([...openAsks(messages)]).toEqual(['1'])
})

it('只看和只看时派出的帮手直接拒绝，其他控制请求按各自协议回', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', events(permission('甲'), { type: 'control_request', request_id: '子', request: { subtype: 'hook_callback', input: { hook_event_name: 'SubagentStart', agent_id: '子' } } }), undefined, [], true)
  await until(async () => expect(await replies(at.dir)).toHaveLength(2))
  await groups.say('cg-1', events(permission('乙', {}, 'Write', '子'), ...['elicitation', '未识别'].map(subtype => ({ type: 'control_request', request_id: subtype, request: { subtype } }))))
  await until(async () => expect(await replies(at.dir)).toHaveLength(5))
  claude(groups).stdout.emit('data', JSON.stringify(permission('丙', { command: '长'.repeat(20_001) })) + '\n')
  await until(async () => expect(await replies(at.dir)).toEqual(expect.arrayContaining([
    ...['甲', '乙', '丙'].map(request_id => expect.objectContaining({ request_id, response: { behavior: 'deny', message: expect.stringContaining(request_id === '丙' ? '拆小' : '没有允许') } })),
    { request_id: 'elicitation', subtype: 'success', response: { action: 'cancel' } },
    { request_id: '未识别', subtype: 'error', error: expect.any(String) },
  ])))
  expect(await permits(groups, 0)).toEqual([])
})

it('等授权时保持忙碌，回答之前的普通问题不冒充同意，自己说话会拒绝全部', async () => {
  const at = await setup(), groups = at.open(Date.now, undefined, undefined, 60)
  await groups.say('cg-1', events('【等你拍板】是否继续？\n- 继续', permission('甲'), permission('乙'), { type: 'result', subtype: 'success' }))
  await permits(groups, 2)
  await new Promise(resolve => setTimeout(resolve, 120))
  expect(groups.count).toBe(1)
  const messages = (await groups.chat('cg-1'))!.messages
  expect(await groups.say('cg-1', '继续', messages[1]!.id)).toBe('ok')
  expect(openAsks((await groups.chat('cg-1'))!.messages).size).toBe(2)
  await groups.say('cg-1', '先别动')
  await until(async () => expect(await replies(at.dir)).toMatchObject([{ response: { behavior: 'deny' } }, { response: { behavior: 'deny' } }]))
})

const quota = (agent: AgentQuota['agent'], state: AgentQuota['state'] = 'out', resetsAt = new Date(2026, 11, 22, 13).getTime()): AgentQuota =>
  ({ agent, state, window: 'week', resetsAt, left: state === 'out' ? 0 : 4 })

it('有活才按分钟提醒，重启、时间抖动、从用完退回快用完都不重复，不弹通知不改变任务', async () => {
  const at = await setup()
  let now = new Date(2026, 11, 20, 12).getTime()
  await history(at, [opening], now)
  const groups = at.open(() => now)
  const low = quota('codex', 'low')
  at.quotas.mockResolvedValue([{ ...low, runsOutAt: now + 600_000 }])
  const check = async (g = groups) => {
    now += 2000
    return (await g.chat('cg-1'))!.messages.filter(m => m.quota)
  }
  expect(await check()).toEqual([])
  at.runs.push(run('codex-worker/1', '当前', { startedAt: now, lastAt: now }))
  const alerts = await check()
  expect(alerts).toMatchObject([{ kind: 'status', quota: 'codex:week:low:' + low.resetsAt }])
  expect(alerts[0]!.text).toMatch(/Codex.*本周.*快用完.*12:10.*13:00/u)
  const tasks = (await groups.chat('cg-1'))!.tasks
  await check()
  expect(at.quotas).toHaveBeenCalledTimes(1)
  at.quotas.mockResolvedValue([quota('codex', 'out', low.resetsAt! + 180_000)])
  now += 60_000
  expect(await check()).toHaveLength(2)
  expect((await groups.chat('cg-1'))!.tasks).toEqual(tasks)
  expect(at.notify).not.toHaveBeenCalled()
  await groups.shutdown()
  at.quotas.mockResolvedValue([low])
  const again = at.open(() => now)
  expect(await check(again)).toHaveLength(2)
  now += 60_000
  at.quotas.mockResolvedValue([quota('codex', 'low', low.resetsAt! + 7 * 86400000)])
  expect(await check(again)).toHaveLength(3)
})

it('Claude 可用时点名仍交给它，额度提示只在紧张时带上，读不到不拦', async () => {
  const at = await setup(), groups = at.open()
  at.quotas.mockResolvedValue([quota('codex'), quota('antigravity', 'low')])
  await groups.say('cg-1', '@Codex 做')
  await until(async () => expect((await at.texts())[0]).toMatch(/^（额度：Codex 本周额度用完了，12月22日 13:00 恢复；Antigravity 本周额度快用完了.*）\n@Codex 做$/u))
  at.quotas.mockResolvedValue([quota('codex', 'ok')])
  await groups.say('cg-1', '可以')
  at.quotas.mockRejectedValue(new Error('读不到'))
  await groups.say('cg-1', '继续')
  await until(async () => expect((await at.texts()).slice(1)).toEqual(['可以', '继续']))
})

interface Sent { rolesFile: string; roles: Record<string, unknown>; script: string; args: string[]; cwd: string; path: string; session: string; pid: number }
async function directSetup() {
  const at = await setup()
  let now = Date.now()
  const groups = at.open(() => now, undefined, 2000, 20000)
  const bin = join(at.home, 'bin')
  await mkdir(bin)
  for (const script of ['codex-worker', 'agy-worker', 'agy-ask']) await writeFile(join(bin, script), [
    '#!/usr/bin/env node',
    "const fs = require('node:fs')",
    "const sent = { rolesFile: process.env.AGENT_ROLES_FILE, roles: JSON.parse(fs.readFileSync(process.env.AGENT_ROLES_FILE)).roles, script: require('node:path').basename(process.argv[1]), args: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH, session: process.env.CLAUDE_CODE_SESSION_ID, pid: process.pid }",
    "fs.appendFileSync('派活', JSON.stringify(sent) + '\\n')",
    "const timer = setInterval(() => { if (!fs.existsSync('等待')) clearInterval(timer) }, 20)",
    'setTimeout(() => process.exit(1), 15000).unref()',
  ].join('\n'), { mode: 0o700 })
  const log = async (): Promise<Sent[]> => (await readFile(join(at.dir, '派活'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const sent = async (n = 1) => {
    await until(async () => expect(await log()).toHaveLength(n))
    return log()
  }
  await writeFile(join(at.dir, '等待'), '')
  cleanups.push(() => rm(join(at.dir, '等待'), { force: true }))
  const repo = async (root = at.home) => {
    await mkdir(join(root, '.git'))
    await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/main')
  }
  const record = (call: Sent, more: Partial<DispatchRun> = {}) => {
    const item = run(call.script + '/20261220-123456-' + call.pid, call.session, {
      dir: at.dir, agent: call.script === 'codex-worker' ? 'codex' : 'antigravity', role: call.args[0] === '--read' ? 'read' : 'write',
      startedAt: now, lastAt: now, ...more,
    })
    at.runs.push(item)
    return item
  }
  at.quotas.mockResolvedValue([quota('claude')])
  return { ...at, groups, repo, log, sent, record, now: () => now, advance: (delta = 2000) => { now += delta } }
}

it('直接点两家只看，参数独立，登记前进度、看板、忙碌和都停下生效', async () => {
  const at = await directSetup(), g = at.groups
  Reflect.get(g, 'options').forGroup = () => ({ proposal: { bots: [
    { kind: 'test', agent: 'codex', model: '示例', effort: 'high' },
    { kind: 'copy', agent: 'antigravity', model: 'gemini-demo', effort: 'low' },
  ] } })
  const text = '@CODEX @Antigravity 查一下「空 格」 $(不执行) 的问题，标题再长也要截断\n还要说清原因'
  expect(await g.say('cg-1', text, undefined, [], true)).toBe('ok')
  const calls = await at.sent(2)
  expect(calls.map(c => c.script).sort()).toEqual(['agy-ask', 'codex-worker'])
  for (const call of calls) {
    expect(call.args).toEqual(['--read', at.dir, expect.stringContaining('总指挥原话：' + text)])
    expect(call.args[2]!.split('\n')[0]!.length).toBeLessThanOrEqual(20)
    expect(call.args[2]!.split('\n')[0]).not.toContain('@')
    expect(call.args[2]).toMatch(/以前同意过的事不等于这次也同意.*删数据.*修改权限.*不提交.*不发布.*只看不改.*给总指挥：/su)
    expect(call.cwd).toBe(at.dir)
    expect(call.rolesFile.startsWith(at.store + '/')).toBe(true)
    expect(call.roles).toEqual({ 'codex-read': { model: '示例', effort: 'high' }, 'agy-copy': { model: 'gemini-demo-low' } })
    expect(call.path.startsWith(at.home + ':')).toBe(true)
    expect(call.session).toBe(await at.session())
  }
  expect(at.available).not.toHaveBeenCalled()
  expect((await g.groups())!.groups[0]!.busy).toBe(true)
  expect(g.count).toBe(1)
  expect((await g.board())!.items.filter(i => i.kind === 'running')).toHaveLength(2)
  expect((await g.chat('cg-1'))!.messages[0]).toMatchObject({ from: 'me', text, look: true })
  expect((await g.chat('cg-1'))!.tasks[0]?.acceptance).toBeUndefined()
  await g.say('cg-1', '进度如何')
  expect((await at.said(g)).at(-1)![2]).toMatch(/Codex.*Antigravity/su)
  expect(await g.halt('cg-1')).toBe(true)
  for (const call of calls) expect(() => process.kill(call.pid, 0)).toThrow(/ESRCH/u)
  expect(g.count).toBe(0)
})

it('直接派写只让一家改，Antigravity 用工作树根目录，外面派来的写入也占用', async () => {
  const at = await directSetup(), g = at.groups
  await g.say('cg-1', '@Codex 改')
  expect((await at.said(g)).at(-1)![2]).toContain('只看不改')
  await at.repo()
  at.runs.push(run('codex-worker/外面', '', { dir: at.home }))
  await g.say('cg-1', '@Antigravity 改')
  expect((await at.said(g)).at(-1)![2]).toContain('等 Codex')
  at.runs.pop()
  await g.say('cg-1', '@antigravity @Codex 改')
  expect((await g.chat('cg-1'))!.tasks[0]?.acceptance).toMatchObject({ doer: ['antigravity'], items: [{ text: '@antigravity @Codex 改', state: 'open' }] })
  expect((await at.sent())[0]).toMatchObject({ script: 'agy-worker', args: [at.home, expect.stringContaining('不提交')] })
  expect((await at.said(g)).some(m => m[2]!.includes('等 Antigravity'))).toBe(true)
  expect((await at.said(g)).some(m => m[2]!.includes('看改动'))).toBe(true)
  await g.halt('cg-1')
})

it('从看改动、看效果发来的话只按他亲手写的点名，自动带上的路径里有 @ 某一家不派活，原文照发', async () => {
  const at = await directSetup(), g = at.groups, text = '1. packages/@codex/ui/a.ts\n   意见：改掉'
  await at.repo()
  await g.say('cg-1', text, undefined, undefined, false, '改掉')
  expect(await at.sent().catch(() => [])).toEqual([])
  await g.say('cg-1', text + '，让 @codex 改', undefined, undefined, false, '改掉，让 @codex 改')
  expect((await at.sent())[0]).toMatchObject({ script: 'codex-worker', args: [expect.any(String), expect.stringContaining('packages/@codex/ui/a.ts')] })
  await g.halt('cg-1')
})

it('Claude 正在动手时不能再派写，能派只看，Antigravity 只看有附件时改请 Codex', async () => {
  const at = await directSetup(), g = at.groups
  await at.repo()
  await g.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await g.say('cg-1', '@Codex 改')
  expect((await at.said(g)).some(m => m[2]!.includes('等 Claude'))).toBe(true)
  const file = await g.attach('cg-1', { name: '参考', bytes: new Uint8Array([1]) })
  if (typeof file === 'string') throw Error(file)
  await g.say('cg-1', '@Antigravity 看', undefined, [file.id], true)
  expect((await at.said(g)).at(-1)![2]).toContain('@Codex')
  await g.say('cg-1', '@Codex 看', undefined, [file.id], true)
  expect((await at.sent())[0]!.args[2]).toContain(join(file.id, '参考'))
  expect((await mine(g)).at(-1)!.files).toEqual([file])
  expect(claude(g).exitCode).toBeNull()
  await g.halt('cg-1')
})

it('没登录时直接派，重启补发，Claude 恢复时另开对话并交接原话', async () => {
  const at = await directSetup(), g = at.groups
  at.quotas.mockResolvedValue([])
  at.available.mockResolvedValueOnce({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'signed-out' } })
  await g.say('cg-1', '@Codex 查定价', undefined, [], true)
  const first = (await at.sent())[0]!
  expect((await at.said(g)).at(-1)![2]).toContain('还没登录')
  await g.shutdown()
  at.record(first, { state: 'done', endedAt: at.now() })
  const again = at.open(at.now)
  await again.resume()
  expect((await at.said(again)).filter(m => m[0] === 'codex')).toEqual([['codex', 'report', '改快了一半。']])
  expect((await again.chat('cg-1'))!.tasks[0]!.state).toBe('done')
  await again.say('cg-1', '进度如何')
  expect((await at.said(again)).at(-1)![2]).toContain('已经做完了')
  await again.say('cg-1', '接着做')
  await until(async () => expect((await at.texts())[0]).toMatch(/以前同意过.*查定价.*改快了一半.*总指挥现在说：.*接着做/su))
  expect((await at.calls())[0]!.args).toContain('--session-id')
  expect((await at.entry()).past).toEqual([first.session])
  expect(await at.session()).not.toBe(first.session)
})

it.each([['codex', true], ['antigravity', true], ['antigravity', false]] as const)('派之前 %s 用完了，只看为 %s，换人一次', async (agent, look) => {
  const at = await directSetup(), g = at.groups
  await at.repo()
  at.quotas.mockResolvedValue([quota('claude'), quota(agent)])
  await g.say('cg-1', '@' + agent + ' 做', undefined, [], look)
  const call = (await at.sent())[0]!
  expect(call.script).toBe(agent === 'codex' ? 'agy-ask' : 'codex-worker')
  expect(call.args[0]).toBe(look ? '--read' : at.dir)
  expect((await at.said(g)).some(m => m[2]!.includes('换给'))).toBe(true)
  at.record(call, { state: 'failed', reason: 'handoff', exitCode: 75 })
  at.advance()
  await g.groups()
  expect((await at.entry()).direct).toBeUndefined()
  expect(await at.log()).toHaveLength(1)
})

it.each(['handoff', 'quota'] as const)('派出后因 %s 交回，只有直接派的活换人且只换一次', async reason => {
  const at = await directSetup(), g = at.groups
  await at.repo()
  await g.say('cg-1', '@Antigravity 改')
  const call = (await at.sent())[0]!
  at.record(call, { state: 'failed', reason })
  at.runs.push(run('agy-worker/其他', call.session, { agent: 'antigravity', state: 'failed', reason }))
  at.advance()
  await g.groups()
  const next = (await at.sent(2))[1]!
  expect(next.args).toEqual([at.dir, expect.stringContaining('前一家做到一半停了，已有的改动留着，接着做')])
  at.record(next, { state: 'failed', reason })
  at.advance()
  await g.groups()
  expect(await at.log()).toHaveLength(2)
  expect((await at.entry()).direct).toBeUndefined()
})

it('Codex 写入不自动转给 Antigravity，两家都用完时说清各自恢复时间', async () => {
  const at = await directSetup(), g = at.groups
  await at.repo()
  at.quotas.mockResolvedValue([quota('claude'), quota('codex')])
  await g.say('cg-1', '@Codex 改')
  expect((await at.said(g)).at(-1)![2]).toMatch(/12月22日 13:00.*@Antigravity/u)
  at.quotas.mockResolvedValue([quota('claude'), quota('codex'), quota('antigravity', 'out', new Date(2026, 11, 23, 14).getTime())])
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  expect((await at.said(g)).at(-1)![2]).toMatch(/12月22日 13:00.*12月23日 14:00/u)
  expect(await at.log()).toEqual([])
})

it.each(['重置', '成功'] as const)('Claude 拒绝后可以直接派，%s后不再直接派', async clear => {
  const at = await directSetup(), g = at.groups
  at.quotas.mockResolvedValue([])
  await g.say('cg-1', events({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: Math.floor(at.now() / 1000) + 60 } }, '【汇报】已收到'))
  await until(async () => expect((await at.said(g)).at(-1)![2]).toBe('已收到'))
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  await at.sent()
  if (clear === '重置') at.advance(61_000)
  else {
    await g.say('cg-1', '继续')
    await until(async () => expect((await at.said(g)).at(-1)![2]).toBe('答：继续'))
  }
  await g.say('cg-1', '@Codex 再查')
  await until(async () => expect((await at.texts()).at(-1)).toContain('@Codex 再查'))
  await g.halt('cg-1')
})

it('编辑和其他工具完整显示输入，点选项后不发新指令，失效不影响普通拍板', async () => {
  const at = await setup(), groups = at.open()
  const edit = { file_path: '完整位置', old_string: '改前', new_string: '改后', replace_all: false }
  const other = { 参数: { 内容: '完整输入', 数量: 5 } }
  await groups.say('cg-1', events('【等你拍板】继续吗？\n- 继续', permission('甲', edit, 'Edit'), permission('乙', other, '其他')))
  const [a, b] = await permits(groups, 2)
  expect(a!.permit!.detail).toMatch(/完整位置.*改前.*改后.*全部替换.*false/su)
  expect(b!.permit!.detail).toBe(JSON.stringify(other))
  claude(groups).stdout.emit('data', '{"type":"control_cancel_request","request_id":"甲"}\n')
  await until(async () => expect(openAsks((await groups.chat('cg-1'))!.messages).size).toBe(2))
  expect(await groups.say('cg-1', '允许这一次', b!.id)).toBe('ok')
  await until(async () => expect(await replies(at.dir)).toMatchObject([{ request_id: '乙', response: { behavior: 'allow', updatedInput: other } }]))
  expect(at.onAsks.mock.lastCall![0]).toMatchObject([{ text: '继续吗？' }])
  expect(await at.texts()).toHaveLength(1)
})

it('额度提醒排在交接之前，退出后原样补送，只看转动手照样认出新话', async () => {
  const at = await setup(), groups = at.open()
  await history(at, [opening, plan], Date.now())
  at.quotas.mockResolvedValue([quota('codex')])
  await writeFile(join(at.dir, '暂停记录'), '')
  expect(await groups.say('cg-1', '接着查', undefined, [], true)).toBe('ok')
  await until(async () => expect((await at.texts())[0]).toMatch(/^（额度：.*）\n这是同一个群.*总指挥现在说：.*只看不改.*接着查/su))
  const text = (await at.texts())[0]
  await groups.shutdown()
  expect((await at.entry()).interrupted.delivery.inputs[0].words).toBe(text)
  await rm(join(at.dir, '暂停记录'))
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.texts())[1]).toBe(text))
  await again.say('cg-1', events(permission('现在')))
  expect((await permits(again))[0]!.permit!.tool).toBe('Bash')
})

it('额度失败后没点名的拍板仍送 Claude，成功后恢复正常派活', async () => {
  const at = await directSetup(), g = at.groups
  at.quotas.mockResolvedValue([])
  await g.say('cg-1', '问我')
  await until(async () => expect((await g.groups())!.groups[0]!.waiting).toBe(true))
  await g.say('cg-1', events('【等你拍板】选哪家？\n- 甲', { type: 'result', is_error: true, result: "You've hit your weekly limit" }))
  await until(async () => expect((await at.said(g)).at(-1)![2]).toContain('直接交给它做'))
  const question = (await g.chat('cg-1'))!.messages.findLast(m => m.kind === 'ask')!
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  await at.sent()
  // 重新留下一道普通问题，答案里没有点名。
  claude(g).stdout.emit('data', JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '【等你拍板】还查吗？\n- 继续' }] } }) + '\n')
  await until(async () => expect((await at.said(g)).at(-1)![2]).toBe('还查吗？'))
  const last = (await g.chat('cg-1'))!.messages.at(-1)!
  expect(await g.say('cg-1', '甲', question.id)).toBe('failed')
  expect(await g.say('cg-1', '继续', last.id)).toBe('ok')
  await until(async () => expect((await at.said(g)).at(-1)![2]).toContain('我选：继续'))
  await g.say('cg-1', '@Codex 查别的')
  await until(async () => expect((await at.texts()).at(-1)).toContain('@Codex 查别的'))
  await g.halt('cg-1')
})

it('直接派活在登记后停下，即使同时因额度交回也不会再派', async () => {
  const at = await directSetup(), g = at.groups
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  const item = at.record((await at.sent())[0]!)
  at.advance()
  expect((await g.chat('cg-1'))!.runs.map(r => r.id)).toEqual([item.id])
  at.stop.mockImplementationOnce(async () => {
    Object.assign(item, { state: 'failed', reason: 'quota' })
    return 'stopped'
  })
  await g.halt('cg-1')
  expect(at.stop).toHaveBeenCalledWith(item.id)
  expect(await at.log()).toHaveLength(1)
  expect((await at.entry()).direct).toBeUndefined()
})

it('直接派活时 Claude 歇着，退出不把活当成 Claude 派的，重启后只补它自己的报告', async () => {
  const at = await directSetup(), g = at.groups
  at.quotas.mockResolvedValue([])
  await g.say('cg-1', '你好')
  await until(() => expect(g.count).toBe(0))
  at.quotas.mockResolvedValue([quota('claude')])
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  await g.chat('cg-1')
  const item = at.record((await at.sent())[0]!)
  await g.shutdown()
  expect((await at.entry()).interrupted).toBeUndefined()
  Object.assign(item, { state: 'done', endedAt: at.now() })
  const again = at.open(at.now)
  await again.resume()
  expect((await at.said(again)).filter(m => m[1] === 'report')).toHaveLength(1)
  expect(await at.calls()).toHaveLength(1)
})

it('没装 Claude 时也能直接派，普通拍板按点中的那一题和它原来的只看选择', async () => {
  const at = await directSetup(), g = at.groups
  await history(at, [{ ...opening, look: true }, { kind: 'ask', text: '让谁查？', options: ['@Codex 查'] }], at.now())
  at.quotas.mockResolvedValue([])
  at.available.mockResolvedValueOnce({ ...await at.available(), state: { agent: 'claude', available: false, problem: 'not-installed' } })
  expect(await g.say('cg-1', '@Codex 查', '1')).toBe('ok')
  expect((await at.sent())[0]!.args).toEqual(['--read', at.dir, expect.stringContaining('让谁查？')])
  expect((await mine(g)).at(-1)).toMatchObject({ answer: '1', look: true })
  expect((await at.said(g)).at(-1)![2]).toContain('没装 Claude')
  await g.halt('cg-1')
})

it('直接派活回答拍板时在原话前原样带上点中的原题，超长截断，找不到不加', () => {
  const hist: GroupMessage[] = [
    { id: '0', at: 0, from: 'me', kind: 'say', text: '长'.repeat(3000) },
    { id: 'ask-1', at: 1, from: 'claude', kind: 'ask', text: '由谁查 APP_ID 是否重复？' },
    { id: 'ask-2', at: 2, from: 'claude', kind: 'ask', text: '要不要清理旧缓存？' },
  ]
  const reply: GroupMessage = { id: '3', at: 3, from: 'me', kind: 'say', text: '@Codex 查', answer: 'ask-1' }
  const picked = assignment(reply, hist, '/项目', '', 'Claude Code 额度用完了')
  expect(picked.task).toContain('总指挥回答的这道题：由谁查 APP_ID 是否重复？\n总指挥原话：@Codex 查')
  expect(picked.task).not.toContain('要不要清理旧缓存？')

  // answer 指向找不到或不是 ask 的 id 时不加这行。
  const missing = assignment({ ...reply, answer: 'no-such-id' }, hist, '/项目', '', 'Claude Code 额度用完了')
  expect(missing.task).not.toContain('总指挥回答的这道题：')
  const nonAsk = assignment({ ...reply, answer: '0' }, hist, '/项目', '', 'Claude Code 额度用完了')
  expect(nonAsk.task).not.toContain('总指挥回答的这道题：')

  // 多行和特殊字符原样保留，超过 1500 字截断并带省略提示。
  const more = '…（后面略，原文见群记录）'
  const rawAsk = '保留 `foo**bar` 和 _test_ 吗？\n第二行也要原样带上'
  const longAsk = '题'.repeat(1600)
  const extraHist: GroupMessage[] = [
    { id: 'ask-raw', at: 1, from: 'claude', kind: 'ask', text: rawAsk },
    { id: 'ask-long', at: 2, from: 'claude', kind: 'ask', text: longAsk },
  ]
  const rawWork = assignment({ ...reply, answer: 'ask-raw' }, extraHist, '/项目', '', 'Claude Code 额度用完了')
  expect(rawWork.task).toContain('总指挥回答的这道题：' + rawAsk + '\n总指挥原话：@Codex 查')
  const longWork = assignment({ ...reply, answer: 'ask-long' }, extraHist, '/项目', '', 'Claude Code 额度用完了')
  const clipped = '题'.repeat(1500 - Array.from(more).length) + more
  expect(longWork.task).toContain('总指挥回答的这道题：' + clipped + '\n总指挥原话：@Codex 查')
  expect(longWork.task).not.toContain('题'.repeat(1500))
})

it('手打回复拍板时直接派活带上原题，交接保留当前这件事最新拍板不被长话挤掉', () => {
  const bg: GroupMessage = { id: '0', at: 0, from: 'me', kind: 'say', text: '方案一蓝色、方案二红色。' + '背'.repeat(3000) }
  const ask: GroupMessage = { id: '1', at: 1, from: 'claude', kind: 'ask', text: '改用方案一绿色、方案二紫色，选哪个？' }
  const reply: GroupMessage = { id: '2', at: 2, from: 'me', kind: 'say', text: '@Antigravity 按第二个做' }

  const work = assignment(reply, [bg, ask], '/项目', '', 'Claude Code 额度用完了')
  expect(work.task).toContain('总指挥回答的这道题：改用方案一绿色、方案二紫色，选哪个？\n总指挥原话：@Antigravity 按第二个做')
  expect(work.task).toContain('紫色')

  const brief = handoff([bg, ask, reply], { historyPath: '/群记录', dir: '/项目' })
  expect(Array.from(brief).length).toBeLessThanOrEqual(3000)
  expect(brief).toContain('拍板：改用方案一绿色、方案二紫色，选哪个？ → @Antigravity 按第二个做')

  // 没有未答的普通拍板题（或仅有权限询问 / 已答过）时，手打回复不加原题行；权限询问排在后面时仍配对普通拍板题。
  const permit: GroupMessage = { id: 'p1', at: 2, from: 'claude', kind: 'ask', text: '允许执行命令吗？', permit: { tool: 'Bash', detail: 'rm -rf tmp' } }
  const onlyPermit = assignment({ id: '3', at: 3, from: 'me', kind: 'say', text: '@Antigravity 查' }, [bg, permit], '/项目', '', 'Claude Code 额度用完了')
  expect(onlyPermit.task).not.toContain('总指挥回答的这道题：')
  const alreadyAnswered = assignment({ id: '3', at: 3, from: 'me', kind: 'say', text: '@Antigravity 查' }, [bg, ask, reply], '/项目', '', 'Claude Code 额度用完了')
  expect(alreadyAnswered.task).not.toContain('总指挥回答的这道题：')
  const skipPermit = assignment({ id: '3', at: 3, from: 'me', kind: 'say', text: '@Antigravity 按第二个做' }, [bg, ask, permit], '/项目', '', 'Claude Code 额度用完了')
  expect(skipPermit.task).toContain('总指挥回答的这道题：改用方案一绿色、方案二紫色，选哪个？')

  // 交接只把当前这件事里最新一条拍板提到优先级 8，其余拍板（上一件事或更早一条）仍保持优先级 2 会让位。
  const multi: GroupMessage[] = [
    { id: 'prev-0', at: 0, from: 'me', kind: 'say', text: '上一件事' },
    { id: 'prev-ask', at: 1, from: 'claude', kind: 'ask', text: '旧任务拍板题，用旧方案吗？' },
    { id: 'prev-ans', at: 2, from: 'me', kind: 'say', text: '用旧方案' },
    { id: 'prev-end', at: 3, from: 'claude', kind: 'summary', text: '上一件事做完了。' },
    { id: 'cur-0', at: 4, from: 'me', kind: 'say', text: '方案一蓝色、方案二红色。' + '背'.repeat(3000) },
    { id: 'cur-ask-1', at: 5, from: 'claude', kind: 'ask', text: '当前第一道拍板题，先改样式吗？' },
    { id: 'cur-ans-1', at: 6, from: 'me', kind: 'say', text: '先改样式' },
    { id: 'cur-ask-2', at: 7, from: 'claude', kind: 'ask', text: '改用方案一绿色、方案二紫色，选哪个？' },
    { id: 'cur-ans-2', at: 8, from: 'me', kind: 'say', text: '@Antigravity 按第二个做' },
  ]
  const multiBrief = handoff(multi, { historyPath: '/群记录', dir: '/项目' })
  expect(Array.from(multiBrief).length).toBeLessThanOrEqual(3000)
  expect(multiBrief).toContain('拍板：改用方案一绿色、方案二紫色，选哪个？ → @Antigravity 按第二个做')
  expect(multiBrief).not.toContain('拍板：旧任务拍板题，用旧方案吗？')
  expect(multiBrief).not.toContain('拍板：当前第一道拍板题，先改样式吗？')
})

it('点发送立刻停下，即使还没取到额度也不会派出', async () => {
  const at = await directSetup(), g = at.groups
  const reading = Promise.withResolvers<AgentQuota[]>()
  at.quotas.mockReturnValueOnce(reading.promise)
  const sending = g.say('cg-1', '@Codex 查', undefined, [], true)
  await until(() => expect(at.quotas).toHaveBeenCalled())
  await g.halt('cg-1')
  reading.resolve([quota('claude')])
  expect(await sending).toBe('failed')
  expect(await at.log()).toEqual([])
  expect(at.available).not.toHaveBeenCalled()
})

it('只看派出后用完可以换人，换过去再次用完不换回来', async () => {
  const at = await directSetup(), g = at.groups
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  at.record((await at.sent())[0]!, { state: 'failed', exitCode: 75 })
  at.advance()
  await g.groups()
  const next = (await at.sent(2))[1]!
  expect(next.script).toBe('agy-ask')
  expect(next.args).toEqual(['--read', at.dir, expect.stringContaining('前一家做到一半停了')])
  at.record(next, { state: 'failed', reason: 'quota' })
  at.advance()
  await g.groups()
  expect(await at.log()).toHaveLength(2)
  expect((await at.entry()).direct).toBeUndefined()
})

it('退出时等着换人的活不再派出', async () => {
  const at = await directSetup(), g = at.groups
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  const [sent] = await at.sent()
  await g.groups()
  expect((await at.entry()).direct).toHaveLength(1)
  at.record(sent!, { state: 'failed', reason: 'quota' })
  const reading = Promise.withResolvers<AgentQuota[]>()
  // 脚本启动慢时，定时巡查可能已经读过一次额度。过了缓存期后，等换人这次读取真正开始。
  at.quotas.mockReturnValueOnce(reading.promise)
  at.advance(61_000)
  const sweeping = g.groups()
  await until(() => expect(at.quotas.mock.results.at(-1)?.value).toBe(reading.promise))
  expect((await at.entry()).direct).toBeUndefined()
  await g.shutdown()
  reading.resolve([])
  await sweeping
  expect(await at.log()).toHaveLength(1)
  expect((await at.entry()).direct).toBeUndefined()
})

it('设置里关掉的助手不派；Claude 正开着时点名不重新查登录', async () => {
  const at = await directSetup(), g = at.groups
  at.disabled.push('codex')
  await g.say('cg-1', '@Codex 查', undefined, [], true)
  expect((await at.said(g)).at(-1)![2]).toContain('没打开 Codex')
  expect(await at.log()).toEqual([])
  at.disabled.length = 0
  at.quotas.mockResolvedValue([])
  await g.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const asked = at.available.mock.calls.length
  expect(await g.say('cg-1', '@Codex 再查')).toBe('ok')
  expect(at.available.mock.calls.length).toBe(asked)
  expect(await at.log()).toEqual([])
  await g.halt('cg-1')
})

it('多行内容里冒充别的项也看得出来：每行都缩进', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', events(permission('甲', { command: 'ls\n不受沙箱限制：false', dangerouslyDisableSandbox: true })))
  expect((await permits(groups))[0]!.permit!.detail).toBe('命令：\n    ls\n    不受沙箱限制：false\n不受沙箱限制：true')
})

/** 按本机时间构造毫秒时间戳，保证测试在不同时区下结果一致。 */
const localAt = (year: number, month: number, day: number, hour = 10, minute = 0, second = 0) =>
  new Date(year, month - 1, day, hour, minute, second).getTime()

/** 直接把群记录写入磁盘，方便测试 decisions、recap 与 chat(key, upto)。 */
async function writeGroupLog(store: string, key: string, messages: readonly GroupMessage[]) {
  await mkdir(store, { recursive: true })
  const file = join(store, createHash('sha256').update(key).digest('hex').slice(0, 24) + '.jsonl')
  await writeFile(file, messages.map(m => JSON.stringify(m) + '\n').join(''))
}

it('askOutcomes 准确配对点选项、打字、权限、作废和失效，decisions 汇总全部群决定与长期要求', async () => {
  const t = (m: number) => localAt(2026, 4, 10, 10, m)
  const permitA = { tool: 'Bash', detail: 'pnpm test' }
  const permitB = { tool: 'Write', detail: 'config.json' }
  const permitC = { tool: 'Bash', detail: 'deploy.sh' }
  const sample: GroupMessage[] = [
    { id: 'ask-opt', from: 'claude', kind: 'ask', at: t(1), text: '用方案甲还是方案乙？', options: ['方案甲', '方案乙'] },
    { id: 'ask-type', from: 'codex', kind: 'ask', at: t(2), text: '接口超时设几秒？' },
    // 问进度不算回答。
    { id: 'me-query', from: 'me', kind: 'say', at: t(3), text: '现在什么进度？', query: true },
    // 点选项回答第一题，随后重复点同一题不能覆盖原回答。
    { id: 'me-opt', from: 'me', kind: 'say', at: t(4), text: '方案甲', answer: 'ask-opt' },
    { id: 'me-opt-dup', from: 'me', kind: 'say', at: t(5), text: '方案乙', answer: 'ask-opt' },
    // 权限询问 1：点允许，记录为 permit。
    { id: 'perm-ok', from: 'claude', kind: 'ask', at: t(6), text: '允许执行吗？', options: ['允许这一次', '不允许'], permit: permitA },
    { id: 'me-perm-ok', from: 'me', kind: 'say', at: t(7), text: '允许这一次', answer: 'perm-ok' },
    // 权限询问 2：没点选项，总指挥直接打字，既作废该权限又回答最近未回的普通 ask（ask-type）。
    { id: 'perm-void', from: 'claude', kind: 'ask', at: t(8), text: '允许改配置吗？', options: ['允许这一次', '不允许'], permit: permitB },
    { id: 'me-type', from: 'me', kind: 'say', at: t(9), text: '10 秒就够' },
    // 权限询问 3：过期失效，不进 replies 也不在 open。
    { id: 'perm-exp', from: 'claude', kind: 'ask', at: t(10), text: '允许部署吗？', options: ['允许这一次', '不允许'], permit: permitC },
    { id: 'sys-exp', from: 'claude', kind: 'status', at: t(11), text: '已失效', expired: 'perm-exp' },
    // 只有附件没有文字的回答。
    { id: 'ask-file', from: 'antigravity', kind: 'ask', at: t(12), text: '发一下参考图？' },
    { id: 'me-file', from: 'me', kind: 'say', at: t(13), text: '', files: [
      { id: 'f1', name: '草图一.png', kind: 'image', size: 10 },
      { id: 'f2', name: '说明.txt', kind: 'file', size: 20 },
    ] },
    // 还没回的提问留在 open，不进 replies。
    { id: 'ask-open', from: 'claude', kind: 'ask', at: t(14), text: '要不要发版？', options: ['发', '等等'] },
    // 长期要求 note。
    { id: 'note-1', from: 'claude', kind: 'note', at: t(15), text: '所有对外接口保持向后兼容。' },
  ]

  const out = askOutcomes(sample)
  expect([...out.open]).toEqual(['ask-open'])
  expect([...openAsks(sample)]).toEqual(['ask-open'])
  expect([...out.replies.entries()].map(([id, msg]) => [id, msg.id])).toEqual([
    ['ask-opt', 'me-opt'],
    ['perm-ok', 'me-perm-ok'],
    ['ask-type', 'me-type'],
    ['ask-file', 'me-file'],
  ])

  const at = await setup([
    { key: 'cg-1', name: '项目甲', chats: [{ dir: join(tmpdir(), 'p1'), hidden: false }] },
    { key: 'cg-2', name: '项目乙', chats: [{ dir: join(tmpdir(), 'p2'), hidden: false }] },
  ])
  at.source[0]!.chats[0]!.dir = at.dir
  at.source[1]!.chats[0]!.dir = at.dir
  await writeGroupLog(at.store, 'cg-1', sample)
  await writeGroupLog(at.store, 'cg-2', [
    { id: 'note-2', from: 'me', kind: 'note', at: t(20), text: '发布前必须跑离线测试。' },
  ])

  const groups = at.open(() => t(30))
  const snap = await groups.decisions()
  expect(snap).toEqual({
    at: t(30),
    items: [
      { id: 'note-2', project: 'cg-2', projectName: '项目乙', kind: 'note', choice: '发布前必须跑离线测试。', from: 'claude', at: t(20) },
      { id: 'note-1', project: 'cg-1', projectName: '项目甲', kind: 'note', choice: '所有对外接口保持向后兼容。', from: 'claude', at: t(15) },
      { id: 'ask-file', project: 'cg-1', projectName: '项目甲', kind: 'choice', question: '发一下参考图？', choice: '草图一.png、说明.txt', from: 'antigravity', at: t(13) },
      { id: 'ask-type', project: 'cg-1', projectName: '项目甲', kind: 'choice', question: '接口超时设几秒？', choice: '10 秒就够', from: 'codex', at: t(9) },
      { id: 'perm-ok', project: 'cg-1', projectName: '项目甲', kind: 'permit', question: '允许执行吗？', choice: '允许这一次', permit: permitA, from: 'claude', at: t(7) },
      { id: 'ask-opt', project: 'cg-1', projectName: '项目甲', kind: 'choice', question: '用方案甲还是方案乙？', choice: '方案甲', from: 'claude', at: t(4) },
    ],
  })

  // 禁用了 claude 或派活不可用时返回 null。
  at.disabled.push('claude')
  expect(await groups.decisions()).toBeNull()
  at.disabled.length = 0
  const unavailable = new Groups({
    now: () => t(30), store: at.store, home: at.home, disabled: () => [],
    roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source },
    cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify,
    dispatch: { available: async () => false, state: at.state, detail: at.detail, stop: at.stop },
  })
  cleanups.push(() => unavailable.shutdown())
  expect(await unavailable.decisions()).toBeNull()
})

it('recap 正确处理跨午夜的群内事情与群外派活、过滤闲聊与技术细节、按天返回 done 与 todo', async () => {
  const at = await setup()
  const day1Start = localAt(2026, 4, 10, 10, 0)
  const day1Late = localAt(2026, 4, 10, 23, 50)
  const day2Early = localAt(2026, 4, 11, 0, 10)
  const day2Now = localAt(2026, 4, 11, 9, 0)
  const session = 'sess-group-1'

  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { models: {}, dir: at.dir, session } }))
  await writeGroupLog(at.store, 'cg-1', [
    // 10 号只用一句 say 答完的闲聊：不列进 done。
    { id: 'chat-me', from: 'me', kind: 'say', at: day1Start, text: '这周几放假？' },
    { id: 'chat-re', from: 'claude', kind: 'say', at: day1Start + 1000, text: '周五放假。' },
    // 10 号做完的一件事，但总结是纯文件路径，过 boardText 后被过滤掉，不带 text。
    { id: 'd1-me', from: 'me', kind: 'say', at: day1Start + 10_000, text: '整理构建产物' },
    { id: 'd1-sum', from: 'claude', kind: 'summary', at: day1Start + 20_000, text: 'src/main/build.ts 已改完' },
    // 10 号 23:50 开始的跨午夜事情：10 号结束时在跑，11 号 00:10 总结收尾并带成果。
    { id: 'cross-me', from: 'me', kind: 'say', at: day1Late, text: '加快首页加载速度' },
    { id: 'cross-plan', from: 'claude', kind: 'plan', at: day1Late + 1000, goal: '首页加载提速', text: '先查瓶颈再优化。', tasks: [{ from: 'codex', text: '优化查询' }] },
    { id: 'cross-rep', from: 'codex', kind: 'report', at: day2Early - 2000, began: day1Late + 2000, run: 'codex-worker/in-1', text: '查询耗时降到一半。', results: [{ kind: 'link', name: '性能页', target: 'https://example.com/perf' }] },
    { id: 'cross-sum', from: 'claude', kind: 'summary', at: day2Early, text: '首页打开快了一倍，测试全过。' },
  ])

  const insideRun = run('codex-worker/in-1', session, { title: '优化查询', dir: at.dir, state: 'done', startedAt: day1Late + 2000, endedAt: day2Early - 3000, lastAt: day2Early - 3000 })
  const outsideCross = run('codex-worker/out-1', 'other-sess', { title: '清理旧缓存', dir: at.dir, state: 'done', startedAt: day1Late + 5000, endedAt: day2Early + 5000, lastAt: day2Early + 5000 })
  const outsideDirect = run('direct:msg-direct:0', 'other-sess', { title: '', dir: at.dir, state: 'done', startedAt: day2Early + 10_000, endedAt: day2Early + 20_000, lastAt: day2Early + 20_000 })
  const outsideReview = run('codex-review/rev-1', 'other-sess', { role: 'review', title: '审查 shop', dir: at.dir, state: 'done', exitCode: 0, startedAt: day2Early + 30_000, endedAt: day2Early + 40_000, lastAt: day2Early + 40_000 })
  at.runs.push(insideRun, outsideCross, outsideDirect, outsideReview)
  at.reports.set(outsideCross.id, '给总指挥：清掉了 2 GB 过期的缓存。\n\n细节')
  at.reports.set(outsideDirect.id, '')

  const runsOn = vi.fn(async (day: string) => day === '2026-04-10' ? [insideRun, outsideCross] : [])
  const days = vi.fn(async () => ['2026-04-10', '2026-04-11'])
  const groups = new Groups({
    now: () => day2Now, store: at.store, home: at.home, disabled: () => [],
    roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source },
    cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify,
    dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop, runsOn, days },
  })
  cleanups.push(() => groups.shutdown())

  // 看 10 号：闲聊不进 done；构建产物进 done 且不带被过滤的 text；跨午夜群内事和群外活在 10 号末尾都是 running 且带 settled: true；群内活不单列。
  const day1 = (await groups.recap('2026-04-10'))!
  expect(day1.day).toBe('2026-04-10')
  expect(day1.done).toEqual([
    { id: 'done:d1-sum', project: 'cg-1', projectName: '网店', goal: '整理构建产物', from: 'claude', at: day1Start + 20_000, source: { type: 'message', id: 'd1-sum' }, results: [] },
  ])
  expect(day1.todo).toEqual([
    { id: 'run:codex-worker/out-1', project: 'cg-1', projectName: '网店', kind: 'running', goal: '清理旧缓存', from: 'codex', at: day1Late + 5000, source: { type: 'run', id: 'codex-worker/out-1' }, outside: true, settled: true },
    { id: 'task:cg-1:cross-me', project: 'cg-1', projectName: '网店', kind: 'running', goal: '首页加载提速', from: 'codex', at: day1Late + 2000, source: { type: 'message', id: 'cross-me' }, settled: true },
  ])

  // 看今天（11 号）：跨午夜群内事进 done 并带 results，群内活不单列；群外活进 done，无标题用兜底 goal，direct: 指向消息 id；审查不进 done；今天不带 settled。
  const day2 = (await groups.recap())!
  expect(day2.day).toBe('2026-04-11')
  expect(day2.todo).toEqual([])
  expect(day2.done).toEqual([
    { id: 'run:direct:msg-direct:0', project: 'cg-1', projectName: '网店', goal: '这件活做完了。', from: 'codex', at: day2Early + 20_000, source: { type: 'message', id: 'msg-direct' }, results: [], outside: true },
    { id: 'run:codex-worker/out-1', project: 'cg-1', projectName: '网店', goal: '清理旧缓存', text: '清掉了 2 GB 过期的缓存。', from: 'codex', at: day2Early + 5000, source: { type: 'run', id: 'codex-worker/out-1' }, results: [], outside: true },
    { id: 'done:cross-sum', project: 'cg-1', projectName: '网店', goal: '首页加载提速', text: '首页打开快了一倍，测试全过。', from: 'claude', at: day2Early, source: { type: 'message', id: 'cross-sum' }, results: [{ kind: 'link', name: '性能页', message: 'cross-rep', index: 0 }] },
  ])
})

it('recap 以前的日子标出 settled 且不把今天正在说话算进去，看今天永不带 settled', async () => {
  const dirA = await realpath(await mkdtemp(join(tmpdir(), 'recap-a-')))
  const dirB = await realpath(await mkdtemp(join(tmpdir(), 'recap-b-')))
  const dirC = await realpath(await mkdtemp(join(tmpdir(), 'recap-c-')))
  cleanups.push(() => rm(dirA, { recursive: true, force: true }), () => rm(dirB, { recursive: true, force: true }), () => rm(dirC, { recursive: true, force: true }))
  const at = await setup([
    { key: 'cg-a', name: '项目甲', chats: [{ dir: dirA, hidden: false }] },
    { key: 'cg-b', name: '项目乙', chats: [{ dir: dirB, hidden: false }] },
    { key: 'cg-c', name: '项目丙', chats: [{ dir: dirC, hidden: false }] },
  ])
  const d9 = localAt(2026, 4, 9, 15, 0)
  const d10 = localAt(2026, 4, 10, 14, 0)
  const d11 = localAt(2026, 4, 11, 10, 0)

  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({
    'cg-a': { models: {}, dir: dirA, session: 's-a' },
    'cg-b': { models: {}, dir: dirB, session: 's-b' },
    'cg-c': { models: {}, dir: dirC, session: 's-c' },
  }))
  // 群甲：9 号留下的老 ask 在 11 号已回（10 号看为 settled）；10 号新 ask 一直没回（不带 settled）。
  await writeGroupLog(at.store, 'cg-a', [
    { id: 'a-me', from: 'me', kind: 'say', at: d9, text: '重构通知模块' },
    { id: 'a-ask-old', from: 'claude', kind: 'ask', at: d9 + 1000, text: '旧方案保留吗？', options: ['保留', '删掉'] },
    { id: 'a-ask-open', from: 'claude', kind: 'ask', at: d10 + 1000, text: '要同步推送吗？', options: ['要', '不要'] },
    { id: 'a-ans', from: 'me', kind: 'say', at: d11 - 5000, text: '删掉', answer: 'a-ask-old' },
  ])
  // 群乙：10 号卡在 blocked，11 号总结收尾（10 号看为 settled）。
  await writeGroupLog(at.store, 'cg-b', [
    { id: 'b-me', from: 'me', kind: 'say', at: d10, text: '补全导出功能' },
    { id: 'b-fail', from: 'codex', kind: 'failed', at: d10 + 2000, text: '导出接口超时。详细报错略。' },
    { id: 'b-sum', from: 'claude', kind: 'summary', at: d11 - 3000, text: '导出功能已完成。' },
  ])
  // 群丙：10 号处于 idle（分过工但还没做完也没在跑），11 号 Claude 正在说话。
  await writeGroupLog(at.store, 'cg-c', [
    { id: 'c-me', from: 'me', kind: 'say', at: d10, text: '写接口文档' },
    { id: 'c-plan', from: 'claude', kind: 'plan', at: d10 + 1000, goal: '补齐接口文档', text: '分工整理。', tasks: [{ from: 'claude', text: '写文档' }] },
  ])

  const failRun = run('codex-worker/fail-1', 'ext-1', { title: '同步报表', dir: dirA, state: 'failed', startedAt: d10 + 3000, endedAt: d10 + 4000, lastAt: d10 + 4000 })
  const reviewStuck = run('codex-review/rev-2', 'ext-2', { role: 'review', title: '审查接口', dir: dirA, state: 'done', exitCode: 3, startedAt: d10 + 5000, endedAt: d10 + 6000, lastAt: d10 + 6000 })
  const stoppedRun = run('codex-worker/stop-1', 'ext-3', { title: '压测脚本', dir: dirA, state: 'stopped', startedAt: d10 + 7000, endedAt: d10 + 8000, lastAt: d10 + 8000 })
  const retryFailOk = run('codex-worker/ok-1', 'ext-4', { title: '同步报表', dir: dirA, state: 'done', startedAt: d11 - 4000, endedAt: d11 - 2000, lastAt: d11 - 2000 })
  const retryRevOk = run('codex-review/rev-3', 'ext-5', { role: 'review', title: '审查接口', dir: dirA, state: 'done', exitCode: 0, startedAt: d11 - 3000, endedAt: d11 - 1000, lastAt: d11 - 1000 })
  at.runs.push(retryFailOk, retryRevOk)

  const runsOn = vi.fn(async (day: string) => day === '2026-04-10' ? [failRun, reviewStuck, stoppedRun] : [])
  const days = vi.fn(async () => ['2026-04-10', '2026-04-11'])
  const groups = new Groups({
    now: () => d11, store: at.store, home: at.home, quotas: at.quotas, idleMs: 60, lostMs: 200, shutdownMs: 2_000, disabled: () => [],
    roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source },
    cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({ HOME: at.home, PATH: at.home + ':' + process.env.PATH }), root: async () => join(at.home, '.claude') },
    notify: at.notify,
    dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop, runsOn, days },
  })
  cleanups.push(() => groups.shutdown())

  // 让群丙的 Claude 在今天（11 号）正在说话。
  await groups.say('cg-c', '一直干')
  await until(async () => expect((await groups.chat('cg-c'))!.claude).toBeDefined())

  const past = (await groups.recap('2026-04-10'))!
  const byId = new Map(past.todo.map(item => [item.id, item]))
  // 顺序：ask -> blocked -> idle -> running。
  expect(past.todo.map(item => item.kind)).toEqual(['ask', 'ask', 'blocked', 'blocked', 'blocked', 'blocked', 'idle'])
  expect(byId.get('ask:a-ask-old')).toMatchObject({ kind: 'ask', settled: true })
  expect(byId.get('ask:a-ask-open')!.settled).toBeUndefined()
  expect(byId.get('task:cg-b:b-me')).toMatchObject({ kind: 'blocked', text: '导出接口超时。', source: { type: 'message', id: 'b-fail' }, settled: true })
  // 群丙今天在说话，看 10 号时仍是 idle 且不带 settled。
  expect(byId.get('task:cg-c:c-me')).toMatchObject({ kind: 'idle', goal: '补齐接口文档', source: { type: 'message', id: 'c-me' } })
  expect(byId.get('task:cg-c:c-me')!.settled).toBeUndefined()
  // 群外失败与两轮审查后来同标题做成，标 settled；被停下没重做，不带 settled。
  expect(byId.get('run:codex-worker/fail-1')).toMatchObject({ kind: 'blocked', outside: true, settled: true })
  expect(byId.get('run:codex-review/rev-2')).toMatchObject({ kind: 'blocked', outside: true, settled: true })
  expect(byId.get('run:codex-worker/stop-1')).toMatchObject({ kind: 'blocked', outside: true })
  expect(byId.get('run:codex-worker/stop-1')!.settled).toBeUndefined()

  // 看今天：群丙是 running，且今天所有 todo 永远不带 settled。
  const today = (await groups.recap())!
  expect(today.todo.every(item => item.settled === undefined)).toBe(true)
  expect(today.todo.find(item => item.id === 'task:cg-c:c-me')).toMatchObject({ kind: 'running', from: 'claude' })
  await groups.halt('cg-c')
})

it('recap 翻页 older/newer、历史日缓存与非法日期校验', async () => {
  const at = await setup()
  const now = localAt(2026, 4, 12, 11, 0)
  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { dir: at.dir, models: {} } }))
  await writeGroupLog(at.store, 'cg-1', [
    { id: 'm-old', from: 'me', kind: 'say', at: localAt(2026, 4, 8, 9, 0), text: '讨论架构' },
  ])
  const runsOn = vi.fn(async (day: string): Promise<DispatchRun[] | null> => day === '2026-04-10'
    ? [run('十号', '', { dir: at.dir, state: 'done', startedAt: localAt(2026, 4, 10), lastAt: localAt(2026, 4, 10) })] : [])
  const days = vi.fn(async () => ['2026-04-10'])
  const groups = new Groups({
    now: () => now, store: at.store, home: at.home, disabled: () => [],
    roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source },
    cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify,
    dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop, runsOn, days },
  })
  cleanups.push(() => groups.shutdown())

  // 今天（12 号）没有任何记录：older 指到派活目录日期 10 号，newer 不带。
  const d12 = (await groups.recap())!
  expect([d12.day, d12.older, d12.newer]).toEqual(['2026-04-12', '2026-04-10', undefined])
  expect(runsOn).toHaveBeenCalledWith('2026-04-10')

  // 翻到 10 号：older 是群消息日期 8 号，newer 能翻回没有记录的今天（12 号）。
  const d10 = (await groups.recap('2026-04-10'))!
  expect([d10.day, d10.older, d10.newer]).toEqual(['2026-04-10', '2026-04-08', '2026-04-12'])
  expect(runsOn).toHaveBeenCalledTimes(1)

  // 再看一次 10 号命中缓存，不重复调 runsOn。
  await groups.recap('2026-04-10')
  expect(runsOn).toHaveBeenCalledTimes(1)

  // 最早一天（8 号）：没有 older，newer 指到 10 号。
  const d8 = (await groups.recap('2026-04-08'))!
  expect([d8.day, d8.older, d8.newer]).toEqual(['2026-04-08', undefined, '2026-04-10'])

  // 没读到的那次不记住，下次再读。
  runsOn.mockResolvedValueOnce(null)
  await groups.recap('2026-04-09')
  await groups.recap('2026-04-09')
  expect(runsOn.mock.calls.filter(([day]) => day === '2026-04-09')).toHaveLength(2)

  // 不存在的日期、格式不对、晚于今天一律返回 null。
  expect(await groups.recap('2026-02-30')).toBeNull()
  expect(await groups.recap('2026-4-10')).toBeNull()
  expect(await groups.recap('not-a-day')).toBeNull()
  expect(await groups.recap('2026-04-13')).toBeNull()
})

it('同时派给两家、一家已经汇报另一家跨天还在干：回看那天是正在推进，不标后来已处理；都交了才标', async () => {
  const at = await setup()
  const day1 = localAt(2026, 4, 10, 23, 0), now = localAt(2026, 4, 11, 9, 0), session = 'sess-two'
  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { models: {}, dir: at.dir, session } }))
  await writeGroupLog(at.store, 'cg-1', [
    { id: 't-me', from: 'me', kind: 'say', at: day1, text: '查一下为什么慢' },
    { id: 't-rep', from: 'codex', kind: 'report', at: day1 + 60_000, began: day1 + 1000, run: 'codex-worker/two-1', direct: 't-me', text: '查询没走索引。' },
  ])
  const first = run('codex-worker/two-1', session, { dir: at.dir, state: 'done', startedAt: day1 + 1000, endedAt: day1 + 50_000, lastAt: day1 + 50_000 })
  let second = run('agy-ask-read/two-2', session, { agent: 'antigravity', dir: at.dir, state: 'running', startedAt: day1 + 2000, lastAt: now })
  const groups = new Groups({
    now: () => now, store: at.store, home: at.home, disabled: () => [],
    roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source },
    cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify,
    dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop, runsOn: async () => [first, second], days: async () => ['2026-04-10'] },
  })
  cleanups.push(() => groups.shutdown())
  const shown = async () => (await groups.recap('2026-04-10'))!.todo.map(item => [item.kind, item.settled])
  expect(await shown()).toEqual([['running', undefined]])
  second = { ...second, state: 'done', endedAt: now - 1000, lastAt: now - 1000 }
  expect(await shown()).toEqual([['running', true]])
})

it('做完的事第二天说「继续」又有新汇报：第二天的成果是新汇报，不被前一天的总结盖住', async () => {
  const at = await setup()
  const now = localAt(2026, 4, 12, 11, 0)
  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({ 'cg-1': { dir: at.dir, models: {} } }))
  await writeGroupLog(at.store, 'cg-1', [
    { id: 'm1', from: 'me', kind: 'say', at: localAt(2026, 4, 11, 9, 0), text: '改登录页' },
    { id: 'm2', from: 'claude', kind: 'summary', at: localAt(2026, 4, 11, 10, 0), text: '登录页改好了。' },
    { id: 'm3', from: 'me', kind: 'say', at: localAt(2026, 4, 12, 9, 0), text: '继续' },
    { id: 'm4', from: 'claude', kind: 'report', at: localAt(2026, 4, 12, 10, 0), text: '注册页也改好了。' },
  ])
  const groups = new Groups({
    now: () => now, store: at.store, home: at.home, disabled: () => [],
    roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source },
    cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify,
    dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop, runsOn: async () => [], days: async () => [] },
  })
  cleanups.push(() => groups.shutdown())
  expect((await groups.recap())!.done.map(item => [item.goal, item.text])).toEqual([['改登录页', '注册页也改好了。']])
  expect((await groups.recap('2026-04-11'))!.done.map(item => item.text)).toEqual(['登录页改好了。'])
})

it('chat 带 upto 时从那条起都带上，与 oldest 合并，找不到当没带', async () => {
  const at = await setup()
  const now = localAt(2026, 4, 12, 12, 0)
  const all: GroupMessage[] = Array.from({ length: 450 }, (_, index) => ({
    id: `m-${index}`,
    from: 'claude',
    kind: index === 10 ? 'ask' : 'say',
    at: now - 500_000 + index * 1000,
    text: `消息 ${index}`,
  }))
  await writeGroupLog(at.store, 'cg-1', all)
  const groups = at.open(() => now)

  // upto 比未答的 ask（第 10 条）更早：从第 3 条起全部带上。
  const from3 = (await groups.chat('cg-1', 'm-3'))!.messages
  expect([from3[0]!.id, from3.length]).toEqual(['m-3', 447])

  // upto 比未答的 ask（第 10 条）晚：和 oldest 合并，仍从第 10 条起带上。
  const from200 = (await groups.chat('cg-1', 'm-200'))!.messages
  expect([from200[0]!.id, from200.length]).toEqual(['m-10', 440])

  // 去掉未答的 ask 后再测：upto 找不到当没带，只留最近 400 条。
  all[10] = { ...all[10]!, kind: 'say' }
  await writeGroupLog(at.store, 'cg-1', all)
  const fresh = at.open(() => now)
  const missing = (await fresh.chat('cg-1', 'no-such-id'))!.messages
  expect([missing[0]!.id, missing.length]).toEqual(['m-50', 400])
})

it('另开的事归进看板和决定，归到父群并带事标记，同消息号不撞，提醒与待拍板带群名和事名', async () => {
  const at = await setup()
  const t = (m: number) => localAt(2026, 4, 12, 10, m)
  const now = t(30)
  const copy1 = join(at.home, '.agent-monitor/copies/1/shop')
  const copy2 = join(at.home, '.agent-monitor/copies/2/shop')
  await mkdir(copy1, { recursive: true })
  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({
    'cg-1': { models: {}, dir: at.dir, session: 'sess-main' },
    'thing:1': {
      dir: copy1,
      session: 'sess-t1',
      thing: { parent: 'cg-1', title: '修登录', state: 'open', openedAt: t(0), copy: copy1, branch: 'thing/1', base: 'abc' },
    },
    'thing:2': {
      dir: copy2,
      session: 'sess-t2',
      thing: { parent: 'cg-1', title: '改结账', state: 'open', openedAt: t(1), copy: copy2, branch: 'thing/2', base: 'abc' },
    },
    'thing:3': {
      dir: copy1,
      thing: { parent: 'cg-1', title: '写说明', state: 'open', openedAt: t(1), copy: copy1, branch: 'thing/3', base: 'abc' },
    },
  }))

  // 父群与两件另开的事故意复用相同的消息号，验证看板编号不碰撞且 source.id 保持原样。
  await writeGroupLog(at.store, 'cg-1', [
    { id: 'm-me', from: 'me', kind: 'say', at: t(1), text: '优化首页' },
    { id: 'm-sum', from: 'claude', kind: 'summary', at: t(2), text: '首页优化完了。' },
    { id: 'm-choice', from: 'claude', kind: 'ask', at: t(3), text: '首页要放轮播吗？', options: ['放', '不放'] },
    { id: 'm-ans', from: 'me', kind: 'say', at: t(4), text: '不放', answer: 'm-choice' },
    { id: 'm-note', from: 'claude', kind: 'note', at: t(5), text: '首页保持简洁。' },
    { id: 'm-ask', from: 'claude', kind: 'ask', at: t(6), text: '要发首页版本吗？', options: ['发', '等等'] },
    { id: 'm-fail', from: 'claude', kind: 'failed', at: t(7), text: '首页构建出错了。' },
  ])
  await writeGroupLog(at.store, 'thing:1', [
    { id: 'm-me', from: 'me', kind: 'say', at: t(2), text: '修登录超时' },
    { id: 'm-sum', from: 'claude', kind: 'summary', at: t(3), text: '登录超时修好了。' },
    { id: 'm-choice', from: 'claude', kind: 'ask', at: t(4), text: '令牌有效期设几天？', options: ['7 天', '30 天'] },
    { id: 'm-ans', from: 'me', kind: 'say', at: t(5), text: '7 天', answer: 'm-choice' },
    { id: 'm-note', from: 'claude', kind: 'note', at: t(6), text: '登录接口都要验签名。' },
    { id: 'm-ask', from: 'claude', kind: 'ask', at: t(7), text: '要清掉旧会话吗？', options: ['清', '留着'] },
    { id: 'm-fail', from: 'claude', kind: 'failed', at: t(8), text: '登录单测挂了。' },
  ])
  await writeGroupLog(at.store, 'thing:2', [
    { id: 'm-perm', from: 'claude', kind: 'ask', at: t(5), text: '允许改支付配置吗？', options: ['允许这一次', '不允许'], permit: { tool: 'Write', detail: 'pay.json' } },
    { id: 'm-perm-ans', from: 'me', kind: 'say', at: t(6), text: '允许这一次', answer: 'm-perm' },
    { id: 'm-ask', from: 'claude', kind: 'ask', at: t(9), text: '结账页要保留优惠券吗？', options: ['保留', '去掉'] },
  ])
  at.runs.push(
    run('codex-worker/main', 'sess-main', { dir: at.dir, startedAt: t(10), lastAt: t(10), title: '改首页样式' }),
    run('codex-worker/t1', 'sess-t1', { dir: copy1, startedAt: t(11), lastAt: t(11), title: '补登录测试' }),
  )

  const groups = at.open(() => now)

  // 看板：另开的事归到父群并带 thing，source.id 不变，编号互不相同；群自己不带 thing。
  const board = (await groups.board())!
  expect(board.items.every(item => item.project === 'cg-1' && item.projectName === '网店')).toBe(true)
  expect(new Set(board.items.map(item => item.id)).size).toBe(board.items.length)
  const mainItems = board.items.filter(item => !item.thing)
  expect(mainItems.every(item => !('thing' in item))).toBe(true)
  expect(mainItems.map(item => [item.kind, item.source.id]).sort()).toEqual([
    ['ask', 'm-ask'],
    ['blocked', 'm-fail'],
    ['done', 'm-sum'],
    ['running', 'codex-worker/main'],
  ])
  const thing1Items = board.items.filter(item => item.thing?.key === 'thing:1')
  expect(thing1Items.every(item => item.thing?.title === '修登录')).toBe(true)
  expect(thing1Items.map(item => [item.kind, item.source.id]).sort()).toEqual([
    ['ask', 'm-ask'],
    ['blocked', 'm-fail'],
    ['done', 'm-sum'],
    ['running', 'codex-worker/t1'],
  ])
  expect(board.items.filter(item => item.thing?.key === 'thing:2')).toMatchObject([
    { project: 'cg-1', projectName: '网店', thing: { key: 'thing:2', title: '改结账' }, kind: 'ask', source: { type: 'message', id: 'm-ask' } },
  ])

  // 决定：另开的事的拍板、权限决定和长期要求都归到父群并带 thing，群自己不带 thing。
  const decisions = (await groups.decisions())!
  expect(decisions.items.every(item => item.project === 'cg-1' && item.projectName === '网店')).toBe(true)
  expect(decisions.items.filter(item => !item.thing).every(item => !('thing' in item))).toBe(true)
  expect(decisions.items.map(item => [item.thing?.key ?? 'main', item.thing?.title ?? '', item.kind, item.choice]).sort()).toEqual([
    ['main', '', 'choice', '不放'],
    ['main', '', 'note', '首页保持简洁。'],
    ['thing:1', '修登录', 'choice', '7 天'],
    ['thing:1', '修登录', 'note', '登录接口都要验签名。'],
    ['thing:2', '改结账', 'permit', '允许这一次'],
  ])

  // 待拍板回调 onAsks 包含群自己和两件另开的事，编号不撞。
  await groups.groups()
  const asks = at.onAsks.mock.lastCall![0] as { id: string; project: string; projectName: string; thing?: { key: string; title: string }; source: { id: string } }[]
  expect(asks).toHaveLength(3)
  expect(new Set(asks.map(item => item.id)).size).toBe(3)
  expect(asks.map(item => [item.project, item.projectName, item.thing?.key ?? '', item.thing?.title ?? '', item.source.id]).sort()).toEqual([
    ['cg-1', '网店', '', '', 'm-ask'],
    ['cg-1', '网店', 'thing:1', '修登录', 'm-ask'],
    ['cg-1', '网店', 'thing:2', '改结账', 'm-ask'],
  ])

  // 另开的事发待拍板时，系统通知名写「群名 · 事名」，且 onAsks 同步更新。
  expect(await groups.say('thing:3', '问我')).toBe('ok')
  await until(() => expect(at.notify).toHaveBeenCalledWith('thing:3', '网店 · 写说明', expect.objectContaining({ kind: 'ask', text: '用哪个？' })))
  const updatedAsks = at.onAsks.mock.lastCall![0] as { thing?: { key: string; title: string }; text: string }[]
  expect(updatedAsks.some(item => item.thing?.key === 'thing:3' && item.thing.title === '写说明' && item.text === '用哪个？')).toBe(true)
})

it('每日小结各自按另开的事统计，弃用和合并的没完不进没完，准备中和失败的照算，日期列表算上它们的消息', async () => {
  const at = await setup()
  const now = localAt(2026, 4, 12, 16, 0)
  const todayAt = (h: number, m = 0) => localAt(2026, 4, 12, h, m)
  const earlierAt = localAt(2026, 4, 5, 11, 0)
  const copy = (n: number) => join(at.home, `.agent-monitor/copies/${n}/shop`)
  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({
    'cg-1': { models: {}, dir: at.dir, session: 'sess-main' },
    'thing:open': {
      dir: copy(1), session: 'sess-open',
      thing: { parent: 'cg-1', title: '开着的事', state: 'open', openedAt: earlierAt, copy: copy(1), branch: 't/open', base: 'a' },
    },
    'thing:prep': {
      dir: copy(2), session: 'sess-prep',
      thing: { parent: 'cg-1', title: '准备中的事', state: 'preparing', openedAt: todayAt(9), copy: copy(2), branch: 't/prep', base: 'a' },
    },
    'thing:fail': {
      dir: copy(3), session: 'sess-fail',
      thing: { parent: 'cg-1', title: '失败的事', state: 'failed', openedAt: todayAt(9), copy: copy(3), branch: 't/fail', base: 'a' },
    },
    'thing:merged': {
      dir: copy(4), session: 'sess-merged',
      thing: { parent: 'cg-1', title: '已合并的事', state: 'merged', openedAt: todayAt(9), closedAt: todayAt(14), copy: copy(4), branch: 't/merged', base: 'a' },
    },
    'thing:dropped': {
      dir: copy(5), session: 'sess-dropped',
      thing: { parent: 'cg-1', title: '已放弃的事', state: 'dropped', openedAt: todayAt(9), closedAt: todayAt(14), copy: copy(5), branch: 't/dropped', base: 'a' },
    },
  }))

  // 父群和开着的事故意共用消息号 m-done、m-ask。
  await writeGroupLog(at.store, 'cg-1', [
    { id: 'm-me', from: 'me', kind: 'say', at: todayAt(9, 0), text: '改主页' },
    { id: 'm-done', from: 'claude', kind: 'summary', at: todayAt(10, 0), text: '主页改好了。' },
    { id: 'm-next', from: 'me', kind: 'say', at: todayAt(10, 50), text: '准备上线' },
    { id: 'm-ask', from: 'claude', kind: 'ask', at: todayAt(11, 0), text: '主页要上线吗？', options: ['要', '先不'] },
  ])
  await writeGroupLog(at.store, 'thing:open', [
    { id: 'm-old', from: 'me', kind: 'say', at: earlierAt, text: '更早的排查记录' },
    { id: 'm-old-rep', from: 'claude', kind: 'report', at: earlierAt + 60_000, text: '先记下线索。' },
    { id: 'm-me', from: 'me', kind: 'say', at: todayAt(9, 10), text: '修搜索' },
    { id: 'm-done', from: 'claude', kind: 'summary', at: todayAt(10, 10), text: '搜索修好了。' },
    { id: 'm-next', from: 'me', kind: 'say', at: todayAt(10, 50), text: '搜索提速' },
    { id: 'm-ask', from: 'claude', kind: 'ask', at: todayAt(11, 10), text: '搜索要加缓存吗？', options: ['加', '不加'] },
  ])
  await writeGroupLog(at.store, 'thing:prep', [
    { id: 'p-me', from: 'me', kind: 'say', at: todayAt(10, 20), text: '准备改页头' },
  ])
  await writeGroupLog(at.store, 'thing:fail', [
    { id: 'f-me', from: 'me', kind: 'say', at: todayAt(10, 30), text: '修导出' },
    { id: 'f-err', from: 'claude', kind: 'failed', at: todayAt(10, 40), text: '准备副本失败了。' },
  ])
  await writeGroupLog(at.store, 'thing:merged', [
    { id: 'mg-me', from: 'me', kind: 'say', at: todayAt(9, 30), text: '加分页' },
    { id: 'mg-done', from: 'claude', kind: 'summary', at: todayAt(10, 30), text: '分页做完了。' },
    { id: 'mg-next', from: 'me', kind: 'say', at: todayAt(11, 0), text: '清理旧索引' },
    { id: 'mg-ask', from: 'claude', kind: 'ask', at: todayAt(11, 30), text: '合并后还要清索引吗？', options: ['要', '不要'] },
    { id: 'mg-todo', from: 'me', kind: 'say', at: todayAt(12, 0), text: '顺手再看看样式' },
  ])
  await writeGroupLog(at.store, 'thing:dropped', [
    { id: 'dr-me', from: 'me', kind: 'say', at: todayAt(9, 40), text: '试换主题' },
    { id: 'dr-done', from: 'claude', kind: 'summary', at: todayAt(10, 40), text: '深色主题先做完一版。' },
    { id: 'dr-next', from: 'me', kind: 'say', at: todayAt(11, 0), text: '试试别的配色' },
    { id: 'dr-ask', from: 'claude', kind: 'ask', at: todayAt(11, 40), text: '要继续换配色吗？', options: ['继续', '算了'] },
    { id: 'dr-todo', from: 'me', kind: 'say', at: todayAt(12, 10), text: '再调按钮颜色' },
  ])

  const groups = new Groups({
    now: () => now, store: at.store, home: at.home, disabled: () => [],
    roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source },
    cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify,
    dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop, runsOn: async () => [], days: async () => [] },
  })
  cleanups.push(() => groups.shutdown())

  const today = (await groups.recap())!
  // 日期列表算上只有另开的事里才有的 4 月 5 号。
  expect([today.day, today.older, today.newer]).toEqual(['2026-04-12', '2026-04-05', undefined])
  const earlier = (await groups.recap('2026-04-05'))!
  expect([earlier.day, earlier.older, earlier.newer]).toEqual(['2026-04-05', undefined, '2026-04-12'])

  // 今天做完的都不漏（包含已合并和已放弃的事），全部归到父群并带 thing，id 不撞，source.id 不变。
  expect(today.done.every(item => item.project === 'cg-1' && item.projectName === '网店')).toBe(true)
  expect(new Set(today.done.map(item => item.id)).size).toBe(today.done.length)
  expect(today.done.filter(item => !item.thing).every(item => !('thing' in item))).toBe(true)
  expect(today.done.map(item => [item.thing?.key ?? 'main', item.thing?.title ?? '', item.goal, item.source.id]).sort()).toEqual([
    ['main', '', '改主页', 'm-done'],
    ['thing:dropped', '已放弃的事', '试换主题', 'dr-done'],
    ['thing:merged', '已合并的事', '加分页', 'mg-done'],
    ['thing:open', '开着的事', '修搜索', 'm-done'],
  ])

  // 没完的：dropped 和 merged 都不进「没完」；preparing、failed、open 和父群都照常进。
  expect(today.todo.every(item => item.project === 'cg-1' && item.projectName === '网店')).toBe(true)
  expect(new Set(today.todo.map(item => item.id)).size).toBe(today.todo.length)
  expect(today.todo.filter(item => !item.thing).every(item => !('thing' in item))).toBe(true)
  expect(today.todo.some(item => item.thing?.key === 'thing:dropped' || item.thing?.key === 'thing:merged')).toBe(false)
  expect(today.todo.map(item => [item.thing?.key ?? 'main', item.kind, item.source.id]).sort()).toEqual([
    ['main', 'ask', 'm-ask'],
    ['thing:fail', 'blocked', 'f-err'],
    ['thing:open', 'ask', 'm-ask'],
    ['thing:prep', 'idle', 'p-me'],
  ])

  // 后来才收尾的事，翻到以前还看得到当时没做完的，标成已处理。
  const saved = JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))
  expect(saved['thing:dropped'].thing.closedAt).toBe(todayAt(14))
  const nextDay = new Groups({
    now: () => now + 86_400_000, store: at.store, home: at.home, disabled: () => [], roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source }, cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify, dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop, runsOn: async () => [], days: async () => [] },
  })
  cleanups.push(() => nextDay.shutdown())
  saved['thing:dropped'].thing.closedAt = now + 60_000_000
  await writeFile(join(at.store, 'groups.json'), JSON.stringify(saved))
  const past = (await nextDay.recap('2026-04-12'))!.todo.filter(item => item.thing)
  expect(past.some(item => item.thing!.key === 'thing:merged')).toBe(false)
  expect(past.filter(item => item.thing!.key === 'thing:dropped').map(item => [item.kind, item.settled])).toEqual([['idle', true]])

  // 收尾的事不能再回话，留下的提问不在看板上等拍板。
  const waiting = (await groups.board())!.items.filter(item => item.kind === 'ask').map(item => item.thing?.key ?? 'main').sort()
  expect(waiting).toEqual(['main', 'thing:open'])
  expect((await groups.groups())!.groups.filter(item => item.waiting).map(item => item.key).sort()).toEqual(['cg-1', 'thing:open'])
})

it('另开的事用量各自独立，父群今天合计并去重，单事超线在事里提醒，群日超线只在群里提醒一次', async () => {
  const at = await setup()
  const start = new Date(2026, 11, 18, 12).getTime()
  let now = start
  const copy1 = join(at.home, '.agent-monitor/copies/1/shop')
  const copy2 = join(at.home, '.agent-monitor/copies/2/shop')
  await mkdir(at.store, { recursive: true })
  await mkdir(at.project, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({
    'cg-1': { models: {}, dir: at.dir, session: 'sess-main', past: ['sess-shared'] },
    'thing:1': {
      dir: copy1, session: 'sess-t1', past: ['sess-shared'],
      thing: { parent: 'cg-1', title: '修登录', state: 'open', openedAt: start - 20_000, copy: copy1, branch: 't/1', base: 'a' },
    },
    'thing:2': {
      dir: copy2, session: 'sess-t2',
      thing: { parent: 'cg-1', title: '改结账', state: 'open', openedAt: start - 20_000, copy: copy2, branch: 't/2', base: 'a' },
    },
  }))
  await writeGroupLog(at.store, 'cg-1', [{ id: 'm0', from: 'me', kind: 'say', at: start - 10_000, text: '优化首页' }])
  await writeGroupLog(at.store, 'thing:1', [{ id: 't1-0', from: 'me', kind: 'say', at: start - 10_000, text: '修登录超时' }])
  await writeGroupLog(at.store, 'thing:2', [{ id: 't2-0', from: 'me', kind: 'say', at: start - 10_000, text: '改结账流程' }])

  const json = (rows: object[]) => rows.map(row => JSON.stringify(row) + '\n').join('')
  const reply = (id: string, timestamp: number, total: number) => ({
    type: 'assistant', timestamp,
    message: { id, usage: { input_tokens: total, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } },
  })
  // sess-shared 被父群和 thing:1 同时引用，验证群合计不会算两遍。
  await writeFile(join(at.project, 'sess-shared.jsonl'), json([reply('shared-1', start - 9000, 1_000_000)]))
  await writeFile(join(at.project, 'sess-main.jsonl'), json([reply('main-1', start - 8000, 13_000_000)]))
  await writeFile(join(at.project, 'sess-t1.jsonl'), json([reply('t1-1', start - 7000, 15_000_000)]))
  await writeFile(join(at.project, 'sess-t2.jsonl'), json([reply('t2-1', start - 6000, 15_000_000)]))

  const dispatch = new Dispatch({ home: at.home, now: () => now, inspectProcesses: async () => new Map() })
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  const groups = at.open(() => now, dispatch, 2000, 60, reader)

  // 初始阶段（均早于 usage-since）：不触发提醒；每件事的 today 和 tasks 是它自己的，父群 today 是去重后的合计（1+13+15+15 = 44M）。
  await until(async () => expect((await groups.chat('cg-1'))!.today).toEqual({ claude: 44_000_000 }))
  await until(async () => expect((await groups.chat('thing:1'))!.today).toEqual({ claude: 16_000_000 }))
  await until(async () => expect((await groups.chat('thing:2'))!.today).toEqual({ claude: 15_000_000 }))
  expect((await groups.chat('cg-1'))!.tasks[0]!.tokens).toEqual({ claude: 14_000_000 })
  expect((await groups.chat('thing:1'))!.tasks[0]!.tokens).toEqual({ claude: 16_000_000 })
  expect((await groups.chat('thing:2'))!.tasks[0]!.tokens).toEqual({ claude: 15_000_000 })
  expect(at.notify).not.toHaveBeenCalled()

  // thing:1 追加 6_000_000：它自己达到 22M > 20M（超单事线），但全群合计 50M（刚到日线，不算超）。
  // 只在 thing:1 里发一次单事提醒，通知名写「网店 · 修登录」。
  await appendFile(join(at.project, 'sess-t1.jsonl'), json([reply('t1-2', start + 1000, 6_000_000)]))
  now += 30_000
  await groups.chat('thing:1')
  await until(() => expect(at.notify).toHaveBeenCalledTimes(1))
  expect(at.notify.mock.calls[0]).toEqual([
    'thing:1', '网店 · 修登录', expect.objectContaining({ over: 'task:t1-0' }),
  ])
  expect((await groups.chat('thing:1'))!.messages.map(m => m.over).filter(Boolean)).toEqual(['task:t1-0'])
  expect((await groups.chat('cg-1'))!.messages.map(m => m.over).filter(Boolean)).toEqual([])

  // thing:2 追加 5_000_000：它自己 20M（未超单事线），但全群合计 55M > 50M（超群日线）。
  // 只在父群 cg-1 里发一次日线提醒，通知名写「网店」，事里不发日线提醒。
  await appendFile(join(at.project, 'sess-t2.jsonl'), json([reply('t2-2', start + 31_000, 5_000_000)]))
  now += 30_000
  await groups.chat('thing:2')
  await until(() => expect(at.notify).toHaveBeenCalledTimes(2))
  expect(at.notify.mock.calls[1]).toEqual([
    'cg-1', '网店', expect.objectContaining({ over: 'day:2026-12-18' }),
  ])
  expect((await groups.chat('cg-1'))!.today).toEqual({ claude: 55_000_000 })
  expect((await groups.chat('thing:2'))!.messages.map(m => m.over).filter(Boolean)).toEqual([])

  // 再次刷新父群和各事，群日线提醒不重复发送。
  now += 30_000
  await groups.chat('cg-1')
  await groups.chat('thing:1')
  await groups.chat('thing:2')
  await new Promise(resolve => setTimeout(resolve, 100))
  expect(at.notify).toHaveBeenCalledTimes(2)
})

/** 群聊和一件另开的事，用量按 tokens 给；held 里的等 release 才返回。 */
const usageFamily = async (start: number, tokens: (key: string, now: number) => number | undefined) => {
  const at = await setup()
  const clock = { now: start }
  const copy = join(at.home, '.agent-monitor/copies/1/shop')
  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({
    'cg-1': { models: {}, dir: at.dir, session: 'sess-main' },
    'thing:1': { dir: copy, session: 'sess-t1', thing: { parent: 'cg-1', title: '修登录', state: 'open', openedAt: start - 20_000, copy, branch: 't/1', base: 'a' } },
  }))
  const asked: string[] = []
  let hold: PromiseWithResolvers<void> | undefined
  const groups = new Groups({
    now: () => clock.now, store: at.store, home: at.home, disabled: () => [], roles: async () => chosen, configurable: async () => true,
    projects: { read: async () => at.source }, cli: { available: at.available, refreshShellEnvironment: async () => ({}), environment: () => ({}), root: async () => join(at.home, '.claude') },
    notify: at.notify, dispatch: { available: async () => true, state: at.state, detail: at.detail, stop: at.stop },
    usage: async request => {
      asked.push(request.key)
      const total = tokens(request.key, request.now)
      if (request.key === 'thing:1') await hold?.promise
      return total === undefined ? undefined : { today: { claude: total }, tasks: new Map(), last: new Map(), lastAt: request.now, sources: new Map() }
    },
  })
  cleanups.push(() => groups.shutdown())
  const round = async () => {
    asked.length = 0
    await groups.chat('cg-1'); await groups.chat('thing:1')
    await until(() => expect(new Set(asked)).toEqual(new Set(['cg-1', 'thing:1'])))
  }
  const settle = () => new Promise(resolve => setTimeout(resolve, 200))
  return { notify: at.notify, clock, round, settle, hold: () => { hold = Promise.withResolvers<void>() }, release: () => hold?.resolve() }
}

it('群日超线等同群的事这一轮都算完再提醒，不拿上一轮的旧数去说', async () => {
  const start = new Date(2026, 11, 18, 12).getTime()
  const family = await usageFamily(start, (key, now) => now === start ? (key === 'cg-1' ? 40_000_000 : 1_000_000) : key === 'cg-1' ? 51_000_000 : 10_000_000)
  await family.round()
  await family.settle()
  family.clock.now += 31_000
  family.hold()
  await family.round()
  await family.settle()
  expect(family.notify).not.toHaveBeenCalled()
  family.release()
  await until(() => expect(family.notify).toHaveBeenCalledTimes(1))
  expect(family.notify.mock.calls[0]![2]).toEqual(expect.objectContaining({ text: expect.stringContaining('6100 万'), over: 'day:2026-12-18' }))
})

it('同群有一件没算成，照样按算成的提醒群日超线', async () => {
  const family = await usageFamily(new Date(2026, 11, 18, 12).getTime(), key => key === 'cg-1' ? 51_000_000 : undefined)
  family.hold()
  await family.round()
  await family.settle()
  expect(family.notify).not.toHaveBeenCalled()
  family.release()
  await until(() => expect(family.notify).toHaveBeenCalledTimes(1))
})

it('跨过零点才算完的，不把昨天的用量当成今天的提醒', async () => {
  const start = new Date(2026, 11, 18, 23, 59, 50).getTime()
  const family = await usageFamily(start, (key, now) => now > start ? 1 : key === 'cg-1' ? 51_000_000 : 10_000_000)
  family.hold()
  await family.round()
  await family.settle()
  family.clock.now += 20_000
  family.release()
  await family.settle()
  expect(family.notify).not.toHaveBeenCalled()
})

/** 写一条模拟派活目录（供成效端到端测试复用）。 */
async function writeEffectRun(
  home: string,
  script: 'codex-worker' | 'agy-worker' | 'codex-review' | 'agy-ask-plan',
  name: string,
  meta: { startedAt: number; pid: number; dir: string; model?: string; session?: string; parent?: string },
  files: Record<string, string>,
) {
  const runDir = join(home, 'agent-tools', 'runs', script, name)
  await mkdir(runDir, { recursive: true })
  await writeFile(join(runDir, 'dispatch.json'), JSON.stringify({
    script,
    pid: meta.pid,
    startedAt: meta.startedAt,
    session: meta.session ?? '',
    dir: meta.dir,
    model: meta.model ?? 'demo-model',
    parent: meta.parent ?? '',
  }))
  for (const [rel, content] of Object.entries(files)) {
    const target = join(runDir, rel)
    await mkdir(join(target, '..'), { recursive: true })
    await writeFile(target, content)
  }
  return runDir
}

/** 构造一条 Codex rollout token_count 事件。 */
function codexRolloutLine(at: number, totalTokens: number) {
  return JSON.stringify({
    timestamp: new Date(at).toISOString(),
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { total_tokens: totalTokens, input_tokens: totalTokens, cached_input_tokens: 0, output_tokens: 0 },
      },
    },
  }) + '\n'
}

/** 构造一条 Antigravity events.jsonl step_update 用量事件。 */
function agyUsageLine(conversationId: string, at: number, input: number, cache = 0, output = 0, stepId?: number) {
  return JSON.stringify({
    conversation_id: conversationId,
    timestamp: new Date(at).toISOString(),
    step_update: {
      ...(stepId !== undefined && { step_id: stepId }),
      usage: { input_tokens: input, cache_read_tokens: cache, output_tokens: output },
    },
  }) + '\n'
}

it('effect 端到端汇总续接、返工、旧记录、一次通过分母、中位数、审查、去重与项目归属', async () => {
  const shopDir = '/work/shop'
  const outsideRepo = '/work/outside-repo'
  const copyDir = '/work/copies/1/shop'
  const at = await setup([{ key: 'cg-1', name: '网店', chats: [{ dir: shopDir, hidden: false }] }])
  await mkdir(join(at.home, 'bin'), { recursive: true })
  await writeFile(join(at.home, 'bin', 'codex-worker'), '#!/bin/sh\n')
  await mkdir(at.store, { recursive: true })
  await writeFile(join(at.store, 'groups.json'), JSON.stringify({
    'cg-1': { models: {}, dir: shopDir, session: 'sess-main' },
    'thing:1': { dir: copyDir, session: 'sess-thing', thing: { parent: 'cg-1', title: '补导出', state: 'open', openedAt: 1, copy: copyDir, branch: 't/1', base: 'a' } },
  }))

  const now = new Date(2026, 4, 15, 18, 0, 0).getTime()
  const sec = (day: number, hour: number, minute = 0) => Math.floor(new Date(2026, 4, day, hour, minute, 0).getTime() / 1000)
  const rolloutDir = join(at.home, 'agent-tools', 'codex-home', 'sessions', '2026', '05', '15')
  await mkdir(rolloutDir, { recursive: true })

  // Codex 件 1：同一 thread 续接两次 + try-1 共享同一 rollout，派活前累计 50_000 不算、只读续接 80_000 不算、临时目录 70_000 不算，只算两次有效时段增量 (4_000 + 6_000 = 10_000)。
  // 第一次 check_failed(retries=1)，续接 passed(retries=2) -> rework = 1 + 2 + 1 = 4。
  const t1 = '11111111-1111-4111-8111-111111111111'
  await writeFile(join(rolloutDir, `rollout-2026-05-15T10-00-00-${t1}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: t1, cwd: copyDir } }) + '\n'
    + codexRolloutLine(sec(15, 9, 55) * 1000, 50_000)
    + codexRolloutLine(sec(15, 10, 4) * 1000, 54_000)
    + codexRolloutLine(sec(15, 10, 7) * 1000, 134_000)
    + codexRolloutLine(sec(15, 10, 12) * 1000, 140_000)
    + codexRolloutLine(sec(15, 10, 17) * 1000, 210_000))
  await writeEffectRun(at.home, 'codex-worker', '20260515-100000-101', {
    startedAt: sec(15, 10, 0), pid: 101, dir: copyDir, model: 'model-a', session: 'sess-thing',
  }, {
    'task.md': '修复导出格式',
    'exit': `1 ${sec(15, 10, 5)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'check_failed', retries: 1 }),
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t1 }) + '\n',
    'try-1/events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t1 }) + '\n',
  })
  // 同会话只读续接（10:06-10:08）不计入 writes，也不混入用量。
  await writeEffectRun(at.home, 'codex-worker', '20260515-100600-111', {
    startedAt: sec(15, 10, 6), pid: 111, dir: copyDir, model: 'model-a', session: 'sess-thing',
  }, {
    'task.md': '【只读任务】复查日志',
    'exit': `0 ${sec(15, 10, 8)}`,
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t1 }) + '\n',
  })
  await writeEffectRun(at.home, 'codex-worker', '20260515-101000-102', {
    startedAt: sec(15, 10, 10), pid: 102, dir: copyDir, model: 'model-b', session: 'sess-thing',
  }, {
    'task.md': '续接修复导出格式',
    'exit': `0 ${sec(15, 10, 14)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 2 }),
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t1 }) + '\n',
  })
  // 同会话 /tmp 派活（10:16-10:18）不计入 writes，也不混入用量。
  await writeEffectRun(at.home, 'codex-worker', '20260515-101600-112', {
    startedAt: sec(15, 10, 16), pid: 112, dir: '/tmp/scratch-reuse', model: 'model-b',
  }, {
    'task.md': '临时目录复测',
    'exit': `0 ${sec(15, 10, 18)}`,
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t1 }) + '\n',
  })

  // Codex 件 2：单次 passed，retries=0，用量 30_000，归到群外目录。
  const t2 = '22222222-2222-4222-8222-222222222222'
  await writeFile(join(rolloutDir, `rollout-2026-05-15T11-00-00-${t2}.jsonl`), codexRolloutLine(sec(15, 11, 1) * 1000, 30_000))
  await writeEffectRun(at.home, 'codex-worker', '20260515-110000-103', {
    startedAt: sec(15, 11, 0), pid: 103, dir: outsideRepo, model: 'model-b',
  }, {
    'task.md': '补接口校验',
    'exit': `0 ${sec(15, 11, 2)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t2 }) + '\n',
  })

  // Codex 件 3：单次 blocked（即使退出码非 0 也算做完），retries=0，读不到 rollout（不给 tokens、不进中位数与 top）。
  const t3 = '33333333-3333-4333-8333-333333333333'
  await writeEffectRun(at.home, 'codex-worker', '20260515-120000-104', {
    startedAt: sec(15, 12, 0), pid: 104, dir: shopDir, model: 'model-b',
  }, {
    'task.md': '改权限逻辑',
    'exit': `2 ${sec(15, 12, 6)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'blocked', retries: 0 }),
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t3 }) + '\n',
  })

  // Codex 件 4 & 件 5：取不到会话编号 -> 单独算两件；件 4 旧记录无 outcome(exit 0 -> done)，件 5 坏 outcome(exit 1 -> unfinished)。
  await writeEffectRun(at.home, 'codex-worker', '20260515-130000-105', {
    startedAt: sec(15, 13, 0), pid: 105, dir: shopDir, model: 'model-old',
  }, {
    'task.md': '旧记录成功',
    'exit': `0 ${sec(15, 13, 3)}`,
    'gate.json': JSON.stringify({ result: 'passed' }),
  })
  await writeEffectRun(at.home, 'codex-worker', '20260515-131000-106', {
    startedAt: sec(15, 13, 10), pid: 106, dir: shopDir, model: 'model-old',
  }, {
    'task.md': '坏 outcome 失败',
    'exit': `1 ${sec(15, 13, 11)}`,
    'outcome.json': '{not-json',
  })

  // Codex 件 6：error（即使退出码 0 也算没做完，不进验收一次通过分母）。
  await writeEffectRun(at.home, 'codex-worker', '20260515-132000-107', {
    startedAt: sec(15, 13, 20), pid: 107, dir: shopDir, model: 'model-b',
  }, {
    'task.md': '把关异常',
    'exit': `0 ${sec(15, 13, 21)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'error', retries: 0 }),
  })

  // Codex 续接正在跑：第一段结束、第二段还在跑 -> 整件活不算进成效。
  const liveThread = '44444444-4444-4444-8444-444444444444'
  const liveStarted = sec(15, 17, 50)
  await writeEffectRun(at.home, 'codex-worker', '20260515-174000-108', {
    startedAt: sec(15, 17, 40), pid: 108, dir: shopDir,
  }, {
    'task.md': '正在续接的活',
    'exit': `1 ${sec(15, 17, 45)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'check_failed', retries: 0 }),
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: liveThread }) + '\n',
  })
  await writeEffectRun(at.home, 'codex-worker', '20260515-175000-109', {
    startedAt: liveStarted, pid: 109, dir: shopDir,
  }, {
    'task.md': '正在续接的活',
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: liveThread }) + '\n',
  })

  // 临时目录的活：全部排除。
  await writeEffectRun(at.home, 'codex-worker', '20260515-140000-110', {
    startedAt: sec(15, 14, 0), pid: 110, dir: '/tmp/scratch-job',
  }, {
    'task.md': '临时目录不算',
    'exit': `0 ${sec(15, 14, 2)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
  })

  // Antigravity 件 1：try-1 与根 events.jsonl 重复出现 step_id=1（只算一次 1000）+ try-2(2000) + root step_id=2(3000) = 6000。
  const agy1 = 'aaaaaaaa-1111-4111-8111-111111111111'
  await writeEffectRun(at.home, 'agy-worker', '20260515-150000-201', {
    startedAt: sec(15, 15, 0), pid: 201, dir: shopDir, model: 'agy-m1',
  }, {
    'task.md': '实现筛选器',
    'exit': `0 ${sec(15, 15, 5)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'unreviewed', retries: 0 }),
    'try-1/events.jsonl': agyUsageLine(agy1, sec(15, 15, 1) * 1000, 1000, 0, 0, 1),
    'try-2/events.jsonl': agyUsageLine(agy1, sec(15, 15, 2) * 1000, 1500, 500, 0, 2),
    'events.jsonl': agyUsageLine(agy1, sec(15, 15, 1) * 1000, 1000, 0, 0, 1)
      + agyUsageLine(agy1, sec(15, 15, 4) * 1000, 2000, 500, 500, 3),
  })

  // Antigravity 件 2：passed 但 retries=1，用量 2000。
  const agy2 = 'bbbbbbbb-2222-4222-8222-222222222222'
  await writeEffectRun(at.home, 'agy-worker', '20260515-160000-202', {
    startedAt: sec(15, 16, 0), pid: 202, dir: shopDir, model: 'agy-m1',
  }, {
    'task.md': '补分页逻辑',
    'exit': `0 ${sec(15, 16, 3)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 1 }),
    'events.jsonl': agyUsageLine(agy2, sec(15, 16, 2) * 1000, 2000, 0, 0, 1),
  })

  // Antigravity 件 3：no_card 且退出码 0（算做完），用量 10_000；件 4：no_card 且退出码 1（算没做完），用量 4_000。
  const agy3 = 'cccccccc-3333-4333-8333-333333333333'
  await writeEffectRun(at.home, 'agy-worker', '20260515-163000-203', {
    startedAt: sec(15, 16, 30), pid: 203, dir: shopDir, model: 'agy-m1',
  }, {
    'task.md': '无卡成功',
    'exit': `0 ${sec(15, 16, 31)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'no_card', retries: 0 }),
    'events.jsonl': agyUsageLine(agy3, sec(15, 16, 30) * 1000, 10_000, 0, 0, 1),
  })
  const agy4 = 'dddddddd-4444-4444-8444-444444444444'
  await writeEffectRun(at.home, 'agy-worker', '20260515-163500-205', {
    startedAt: sec(15, 16, 35), pid: 205, dir: shopDir, model: 'agy-m1',
  }, {
    'task.md': '无卡失败',
    'exit': `1 ${sec(15, 16, 37)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'no_card', retries: 0 }),
    'events.jsonl': agyUsageLine(agy4, sec(15, 16, 36) * 1000, 4_000, 0, 0, 1),
  })

  // agy-ask 不计入。
  await writeEffectRun(at.home, 'agy-ask-plan', '20260515-164000-204', {
    startedAt: sec(15, 16, 40), pid: 204, dir: shopDir,
  }, {
    'prompt.md': '只问不写',
    'exit': `0 ${sec(15, 16, 41)}`,
  })

  // 审查记录：0 通过，2 和 3 挡上线，1 不计，临时目录不计。
  await writeEffectRun(at.home, 'codex-review', '20260515-170000-301', { startedAt: sec(15, 17, 0), pid: 301, dir: shopDir }, { 'exit': `0 ${sec(15, 17, 1)}` })
  await writeEffectRun(at.home, 'codex-review', '20260515-170100-302', { startedAt: sec(15, 17, 1), pid: 302, dir: shopDir }, { 'exit': `2 ${sec(15, 17, 2)}` })
  await writeEffectRun(at.home, 'codex-review', '20260515-170200-303', { startedAt: sec(15, 17, 2), pid: 303, dir: shopDir }, { 'exit': `3 ${sec(15, 17, 3)}` })
  await writeEffectRun(at.home, 'codex-review', '20260515-170300-304', { startedAt: sec(15, 17, 3), pid: 304, dir: shopDir }, { 'exit': `1 ${sec(15, 17, 4)}` })
  await writeEffectRun(at.home, 'codex-review', '20260515-170400-305', { startedAt: sec(15, 17, 4), pid: 305, dir: '/private/tmp/x' }, { 'exit': `2 ${sec(15, 17, 5)}` })

  const dispatch = new Dispatch({
    home: at.home,
    now: () => now,
    inspectProcesses: async pids => {
      const map = new Map<number, { startedAt: number; command: string }>()
      if (pids.includes(109)) map.set(109, { startedAt: liveStarted * 1000, command: `/bin/bash ${join(at.home, 'bin', 'codex-worker')}` })
      return map
    },
  })
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  const groups = at.open(() => now, dispatch, 2000, 60, reader)

  const snap = (await groups.effect(7))!
  expect('jobs' in snap).toBe(false)
  expect(snap.days).toBe(7)
  expect(snap.at).toBe(now)
  expect(snap.outcomeSince).toBe(sec(15, 10, 0) * 1000)
  expect(snap.reviews).toEqual({ total: 3, blocked: 2 })

  // 目录不属于立项项目的第 2 件不进件数、中位数或一次通过率。
  expect(snap.agents.codex).toEqual({
    jobs: 5,
    unfinished: 2,
    reworked: 1,
    medianTokens: 10_000,
    medianDurationMs: 180_000,
    checkFirstPass: { passed: 1, total: 2 },
    reviewFirstPass: { passed: 0, total: 1 },
  })

  // Antigravity 共 4 件。
  expect(snap.agents.antigravity).toEqual({
    jobs: 4,
    unfinished: 1, // no_card 且 exit 1 算没做完；no_card 且 exit 0 算做完
    reworked: 1,
    // 4 件用量 [2000, 4000, 6000, 10_000] -> (4000 + 6000) / 2 = 5000。
    medianTokens: 5_000,
    // 4 件时长 [1m, 2m, 3m, 5m] -> (2m + 3m) / 2 = 150_000ms。
    medianDurationMs: 150_000,
    checkFirstPass: { passed: 1, total: 2 },
    reviewFirstPass: { passed: 1, total: 1 },
  })

  const topById = new Map(snap.top.map(job => [job.id, job]))
  expect(topById.get('codex-worker/20260515-101000-102')).toEqual({
    id: 'codex-worker/20260515-101000-102',
    title: '修复导出格式',
    project: 'cg-1',
    projectName: '网店',
    agent: 'codex',
    model: 'model-b',
    at: sec(15, 10, 10) * 1000,
    durationMs: 9 * 60_000,
    tokens: 10_000,
    rework: 4,
    result: 'passed',
  })
  expect(topById.has('codex-worker/20260515-110000-103')).toBe(false)
  expect(topById.get('agy-worker/20260515-163000-203')?.result).toBe('no_card')
  expect(topById.get('agy-worker/20260515-163500-205')?.result).toBe('unfinished')
  // 缺失 rollout 的件 3 不得进入 top。
  expect(topById.has('codex-worker/20260515-120000-104')).toBe(false)
  expect(snap.top.map(job => [job.id, job.tokens])).toEqual([
    ['agy-worker/20260515-163000-203', 10_000],
    ['codex-worker/20260515-101000-102', 10_000],
    ['agy-worker/20260515-150000-201', 6_000],
    ['agy-worker/20260515-163500-205', 4_000],
    ['agy-worker/20260515-160000-202', 2_000],
  ])
})

it('effect 跨窗口追齐同一会话给出一致统计、归属按最后一次、偶数中位数不四舍五入且交付前复查开关', async () => {
  const dirA = '/work/project-a'
  const dirB = '/work/project-b'
  const at = await setup([
    { key: 'cg-a', name: '项目甲', chats: [{ dir: dirA, hidden: false }] },
    { key: 'cg-b', name: '项目乙', chats: [{ dir: dirB, hidden: false }] },
  ])
  await mkdir(join(at.home, 'bin'), { recursive: true })
  await writeFile(join(at.home, 'bin', 'codex-worker'), '#!/bin/sh\n')

  const now = new Date(2026, 4, 20, 18, 0, 0).getTime()
  const sec = (day: number, hour: number, minute = 0, second = 0) =>
    Math.floor(new Date(2026, 4, day, hour, minute, second).getTime() / 1000)
  const rolloutDir = join(at.home, 'agent-tools', 'codex-home', 'sessions', '2026', '05', '10')
  await mkdir(rolloutDir, { recursive: true })

  // 跨 7 天边界续接的活：第一次在 10 天前（项目甲，check_failed, retries=1，用量 4000），续接在 5 月 19 号（项目乙，passed, retries=2，用量 6001）。
  const chainThread = 'aaaa0001-1111-4111-8111-111111111111'
  await writeFile(join(rolloutDir, `rollout-2026-05-10T10-00-00-${chainThread}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: chainThread, cwd: dirA } }) + '\n'
    + codexRolloutLine(sec(10, 10, 2) * 1000, 4_000)
    + codexRolloutLine(sec(19, 10, 2) * 1000, 10_001))
  await writeEffectRun(at.home, 'codex-worker', '20260510-100000-601', {
    startedAt: sec(10, 10, 0), pid: 601, dir: dirA, model: 'm1',
  }, {
    'task.md': '跨周续接任务',
    'exit': `1 ${sec(10, 10, 5)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'check_failed', retries: 1 }),
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: chainThread }) + '\n',
  })
  await writeEffectRun(at.home, 'codex-worker', '20260519-100000-602', {
    startedAt: sec(19, 10, 0), pid: 602, dir: dirB, model: 'm2',
  }, {
    'task.md': '续接后换到项目乙',
    'exit': `0 ${sec(19, 10, 4)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 2 }),
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: chainThread }) + '\n',
  })

  // 7 天内第二件 Codex 活：用量 10000，与件 1 (10001) 的中位数应为 10000.5（不四舍五入）。
  // 同时测试扫描时刚好结束（inspectProcesses 期间写 exit）不误报没做完。
  const t2 = 'bbbb0002-2222-4222-8222-222222222222'
  await writeFile(join(rolloutDir, `rollout-2026-05-19T12-00-00-${t2}.jsonl`),
    JSON.stringify({ type: 'session_meta', payload: { id: t2, cwd: dirA } }) + '\n'
    + codexRolloutLine(sec(19, 12, 1) * 1000, 10_000))
  const racingDir = await writeEffectRun(at.home, 'codex-worker', '20260519-120000-603', {
    startedAt: sec(19, 12, 0), pid: 603, dir: dirA, model: 'm2',
  }, {
    'task.md': '刚好结束的活',
    'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: t2 }) + '\n',
  })

  let wroteRacingExit = false
  const dispatch = new Dispatch({
    home: at.home,
    now: () => now,
    inspectProcesses: async () => {
      if (!wroteRacingExit) {
        wroteRacingExit = true
        await writeFile(join(racingDir, 'exit'), `0 ${sec(19, 12, 1)}`)
      }
      return new Map()
    },
  })
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  const groups = at.open(() => now, dispatch, 2000, 60, reader)

  const snap7 = (await groups.effect(7))!
  const snap30 = (await groups.effect(30))!

  // 7 天和 30 天对这件跨边界活给出完全相同的返工、一次通过、总用时与用量。
  expect(snap7.agents.codex).toEqual(snap30.agents.codex)
  expect(snap7.agents.codex).toEqual({
    jobs: 2,
    unfinished: 0, // 刚好结束的活重读 exit=0 不误报没做完
    reworked: 1,
    medianTokens: 10_000.5, // (10_000 + 10_001) / 2 不四舍五入
    medianDurationMs: 300_000, // (9m + 1m) / 2 = 5m
    checkFirstPass: { passed: 0, total: 1 }, // 追齐了 10 天前的第一次 check_failed
    reviewFirstPass: { passed: 0, total: 0 },
  })
  // 项目归属按最后一次派活定（项目乙），返工=1+2+1=4，总用时=5m+4m=9m，用量=10_001。
  expect(snap7.top.find(j => j.id === 'codex-worker/20260519-100000-602')).toEqual({
    id: 'codex-worker/20260519-100000-602',
    title: '跨周续接任务',
    project: 'cg-b',
    projectName: '项目乙',
    agent: 'codex',
    model: 'm2',
    at: sec(19, 10, 0) * 1000,
    durationMs: 9 * 60_000,
    tokens: 10_001,
    rework: 4,
    result: 'passed',
  })
  // outcomeSince 取历史上最早一条有效 outcome.json，与所选 7 天/30 天无关，两者相同（5 月 10 号）。
  expect(snap7.outcomeSince).toBe(sec(10, 10, 0) * 1000)
  expect(snap30.outcomeSince).toBe(sec(10, 10, 0) * 1000)

  // 偶数时长小数均值也不四舍五入。
  const fracDispatch = {
    available: async () => true,
    state: at.state,
    runsOn: async () => [],
    days: async () => [],
    stop: at.stop,
    detail: at.detail,
    effectRuns: async () => ({
      writes: [
        { id: 'codex-worker/a', agent: 'codex' as const, thread: 'a', dir: dirA, session: '', model: 'm', title: '甲', startedAt: now - 20_000, endedAt: now - 10_000, exitCode: 0, running: false, logs: [] },
        { id: 'codex-worker/b', agent: 'codex' as const, thread: 'b', dir: dirA, session: '', model: 'm', title: '乙', startedAt: now - 20_000, endedAt: now - 9_999, exitCode: 0, running: false, logs: [] },
      ],
      reviews: [],
      excluded: [],
      outcomeSince: null,
    }),
  }
  const fracGroups = at.open(() => now, fracDispatch as unknown as Dispatch)
  expect((await fracGroups.effect(7))!.agents.codex.medianDurationMs).toBe(10_000.5)

  // 算完交付前关掉 Claude Code：返回 null 且不写缓存；重新启用后立即重算并返回正常结果。
  let calls = 0
  const raceDispatch = {
    ...fracDispatch,
    effectRuns: async () => {
      calls++
      if (calls === 1) at.disabled.push('claude')
      return { writes: [], reviews: [], excluded: [], outcomeSince: null }
    },
  }
  const raceGroups = at.open(() => now, raceDispatch as unknown as Dispatch)
  expect(await raceGroups.effect(7)).toBeNull()
  at.disabled.length = 0
  expect((await raceGroups.effect(7))!).toMatchObject({ days: 7, reviews: { total: 0, blocked: 0 } })
  expect(calls).toBe(2)
})

it('effect 校验 7 天/30 天边界、top 8 截断、30 秒缓存、空 outcomeSince 与降级 null', async () => {
  const shopDir = '/work/shop'
  const at = await setup([{ key: 'cg-1', name: '网店', chats: [{ dir: shopDir, hidden: false }] }])
  await mkdir(join(at.home, 'bin'), { recursive: true })
  await writeFile(join(at.home, 'bin', 'codex-worker'), '#!/bin/sh\n')

  // 基准时间：2026-05-30 12:00:00。
  // 7 天自然日边界：2026-05-24 00:00:00；30 天自然日边界：2026-05-01 00:00:00。
  let now = new Date(2026, 4, 30, 12, 0, 0).getTime()
  const sec = (year: number, month: number, day: number, hour: number, minute: number, second = 0) =>
    Math.floor(new Date(year, month - 1, day, hour, minute, second).getTime() / 1000)

  // 恰好在 7 天边界上（2026-05-24 00:00:00）：7 天与 30 天都要算。
  await writeEffectRun(at.home, 'agy-worker', '20260524-000000-401', {
    startedAt: sec(2026, 5, 24, 0, 0, 0), pid: 401, dir: shopDir,
  }, {
    'task.md': '七天边界内',
    'exit': `0 ${sec(2026, 5, 24, 0, 1, 0)}`,
    'events.jsonl': agyUsageLine('10000001-0000-4000-8000-000000000001', sec(2026, 5, 24, 0, 0, 30) * 1000, 9000),
  })
  // 比 7 天边界早 1 秒（2026-05-23 23:59:59）：7 天不算，30 天要算。
  await writeEffectRun(at.home, 'agy-worker', '20260523-235959-402', {
    startedAt: sec(2026, 5, 23, 23, 59, 59), pid: 402, dir: shopDir,
  }, {
    'task.md': '七天边界外',
    'exit': `0 ${sec(2026, 5, 24, 0, 0, 30)}`,
    'events.jsonl': agyUsageLine('10000002-0000-4000-8000-000000000002', sec(2026, 5, 24, 0, 0, 10) * 1000, 12_000),
  })
  // 恰好在 30 天边界上（2026-05-01 00:00:00）：30 天要算。
  await writeEffectRun(at.home, 'agy-worker', '20260501-000000-403', {
    startedAt: sec(2026, 5, 1, 0, 0, 0), pid: 403, dir: shopDir,
  }, {
    'task.md': '三十天边界内',
    'exit': `0 ${sec(2026, 5, 1, 0, 1, 0)}`,
    'events.jsonl': agyUsageLine('10000003-0000-4000-8000-000000000003', sec(2026, 5, 1, 0, 0, 30) * 1000, 11_000),
  })
  // 比 30 天边界早 1 秒（2026-04-30 23:59:59）：30 天也不算。
  await writeEffectRun(at.home, 'agy-worker', '20260430-235959-404', {
    startedAt: sec(2026, 4, 30, 23, 59, 59), pid: 404, dir: shopDir,
  }, {
    'task.md': '三十天边界外',
    'exit': `0 ${sec(2026, 5, 1, 0, 0, 30)}`,
    'events.jsonl': agyUsageLine('10000004-0000-4000-8000-000000000004', sec(2026, 5, 1, 0, 0, 10) * 1000, 50_000),
  })

  // 再放 9 件落在 7 天内的活，验证 top 最多 8 件且按用量降序。
  for (let i = 1; i <= 9; i++) {
    const pid = 500 + i
    await writeEffectRun(at.home, 'agy-worker', `20260529-100${i}00-${pid}`, {
      startedAt: sec(2026, 5, 29, 10, i, 0), pid, dir: shopDir,
    }, {
      'task.md': `任务${i}`,
      'exit': `0 ${sec(2026, 5, 29, 10, i, 30)}`,
      'events.jsonl': agyUsageLine(`2000000${i}-0000-4000-8000-00000000000${i}`, sec(2026, 5, 29, 10, i, 10) * 1000, i * 1000),
    })
  }

  const dispatch = new Dispatch({ home: at.home, now: () => now, inspectProcesses: async () => new Map() })
  const effectRunsSpy = vi.spyOn(dispatch, 'effectRuns')
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  const groups = at.open(() => now, dispatch, 2000, 60, reader)

  // 天数不对返回 null。
  expect(await groups.effect(14 as 7)).toBeNull()
  expect(effectRunsSpy).not.toHaveBeenCalled()

  // 7 天窗口：共 10 件（1 件边界内 + 9 件），无 outcome.json 故 outcomeSince 为 null，codex 无数据中位数省略。
  const snap7 = (await groups.effect(7))!
  expect('jobs' in snap7).toBe(false)
  expect(snap7.agents.antigravity.jobs).toBe(10)
  expect(snap7.outcomeSince).toBeNull()
  expect(snap7.agents.codex.medianTokens).toBeUndefined()
  expect(snap7.agents.codex.medianDurationMs).toBeUndefined()
  expect(snap7.top).toHaveLength(8)
  expect(snap7.top.map(job => job.tokens)).toEqual([9000, 9000, 8000, 7000, 6000, 5000, 4000, 3000])
  expect(effectRunsSpy).toHaveBeenCalledTimes(1)

  // 30 秒内重复取 7 天命中缓存，不重扫；取 30 天独立计算。
  now += 29_000
  expect(await groups.effect(7)).toBe(snap7)
  expect(effectRunsSpy).toHaveBeenCalledTimes(1)

  const snap30 = (await groups.effect(30))!
  expect(snap30.agents.antigravity.jobs).toBe(12)
  expect(snap30.top.map(job => job.id).slice(0, 2)).toEqual([
    'agy-worker/20260523-235959-402',
    'agy-worker/20260501-000000-403',
  ])
  expect(snap30.top.some(job => job.id === 'agy-worker/20260430-235959-404')).toBe(false)
  expect(effectRunsSpy).toHaveBeenCalledTimes(2)

  // 超过 30 秒缓存失效，重新扫描。
  now += 2_000
  await groups.effect(7)
  expect(effectRunsSpy).toHaveBeenCalledTimes(3)

  // 关掉 Claude Code 返回 null。
  at.disabled.push('claude')
  expect(await groups.effect(7)).toBeNull()
  at.disabled.length = 0

  // 没装派活脚本返回 null。
  const emptyHome = await realpath(await mkdtemp(join(tmpdir(), 'groups-no-dispatch-')))
  cleanups.push(() => rm(emptyHome, { recursive: true, force: true }))
  const noDispatch = new Dispatch({ home: emptyHome, now: () => now, inspectProcesses: async () => new Map() })
  const groupsWithoutScript = at.open(() => now, noDispatch)
  expect(await groupsWithoutScript.effect(7)).toBeNull()
})

it('effect 的 outcomeSince 包含 30 天窗口外更早的有效记录，跳过坏文件/临时目录/只读，且 7 天与 30 天一致', async () => {
  const shopDir = '/work/shop'
  const at = await setup([{ key: 'cg-1', name: '网店', chats: [{ dir: shopDir, hidden: false }] }])
  await mkdir(join(at.home, 'bin'), { recursive: true })
  await writeFile(join(at.home, 'bin', 'codex-worker'), '#!/bin/sh\n')

  const now = new Date(2026, 4, 30, 12, 0, 0).getTime()
  const sec = (year: number, month: number, day: number, hour: number, minute: number) =>
    Math.floor(new Date(year, month - 1, day, hour, minute, 0).getTime() / 1000)

  // 老项目更早的有效结果不能把起算日期提前。
  await writeEffectRun(at.home, 'codex-worker', '20260201-090000-700', {
    startedAt: sec(2026, 2, 1, 9, 0), pid: 700, dir: '/work/旧项目',
  }, {
    'task.md': '旧项目',
    'exit': `0 ${sec(2026, 2, 1, 9, 2)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
  })
  // 窗口外更早的坏文件、临时目录与只读记录，均应跳过。
  await writeEffectRun(at.home, 'codex-worker', '20260301-090000-701', {
    startedAt: sec(2026, 3, 1, 9, 0), pid: 701, dir: shopDir,
  }, {
    'task.md': '坏 outcome',
    'exit': `0 ${sec(2026, 3, 1, 9, 2)}`,
    'outcome.json': '{broken',
  })
  await writeEffectRun(at.home, 'codex-worker', '20260302-090000-702', {
    startedAt: sec(2026, 3, 2, 9, 0), pid: 702, dir: '/tmp/scratch',
  }, {
    'task.md': '临时目录',
    'exit': `0 ${sec(2026, 3, 2, 9, 2)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
  })
  await writeEffectRun(at.home, 'codex-worker', '20260303-090000-703', {
    startedAt: sec(2026, 3, 3, 9, 0), pid: 703, dir: shopDir,
  }, {
    'task.md': '【只读任务】查记录',
    'exit': `0 ${sec(2026, 3, 3, 9, 2)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
  })

  // 30 天窗口外最早一条有效记录（3 月 10 号）。
  const earliestAt = sec(2026, 3, 10, 10, 0) * 1000
  await writeEffectRun(at.home, 'agy-worker', '20260310-100000-704', {
    startedAt: sec(2026, 3, 10, 10, 0), pid: 704, dir: shopDir,
  }, {
    'task.md': '更早的有效记录',
    'exit': `0 ${sec(2026, 3, 10, 10, 5)}`,
    'outcome.json': JSON.stringify({ version: 1, result: 'passed', retries: 0 }),
  })

  // 7 天窗口内只有一条没有 outcome.json 的活。
  await writeEffectRun(at.home, 'codex-worker', '20260529-100000-705', {
    startedAt: sec(2026, 5, 29, 10, 0), pid: 705, dir: shopDir,
  }, {
    'task.md': '窗口内无 outcome 的活',
    'exit': `0 ${sec(2026, 5, 29, 10, 3)}`,
  })

  const dispatch = new Dispatch({ home: at.home, now: () => now, inspectProcesses: async () => new Map() })
  const groups = at.open(() => now, dispatch)

  const snap7 = (await groups.effect(7))!
  const snap30 = (await groups.effect(30))!
  expect(snap7.outcomeSince).toBe(earliestAt)
  expect(snap30.outcomeSince).toBe(earliestAt)
})

it('effect 旧记录退出码 3 记为 returned 且不算没做完，143/124/1 仍为 unfinished；no_card 非 0 退出改记 unfinished', async () => {
  const shopDir = '/work/shop'
  const at = await setup([{ key: 'cg-1', name: '网店', chats: [{ dir: shopDir, hidden: false }] }])
  await mkdir(join(at.home, 'bin'), { recursive: true })
  await writeFile(join(at.home, 'bin', 'codex-worker'), '#!/bin/sh\n')

  const now = new Date(2026, 4, 20, 18, 0, 0).getTime()
  const sec = (hour: number, minute: number) => Math.floor(new Date(2026, 4, 20, hour, minute, 0).getTime() / 1000)
  const rolloutDir = join(at.home, 'agent-tools', 'codex-home', 'sessions', '2026', '05', '20')
  await mkdir(rolloutDir, { recursive: true })

  // Codex 旧记录（无 outcome.json）：退出码 0 -> done，3 -> returned（不算没做完），143/124/1 -> unfinished（算没做完）。
  const legacyCodes = [
    { code: 0, pid: 801, min: 10, tokens: 5000, thread: '80000001-0000-4000-8000-000000000001' },
    { code: 3, pid: 802, min: 15, tokens: 4000, thread: '80000002-0000-4000-8000-000000000002' },
    { code: 143, pid: 803, min: 20, tokens: 3000, thread: '80000003-0000-4000-8000-000000000003' },
    { code: 124, pid: 804, min: 25, tokens: 2000, thread: '80000004-0000-4000-8000-000000000004' },
    { code: 1, pid: 805, min: 30, tokens: 1000, thread: '80000005-0000-4000-8000-000000000005' },
  ] as const
  for (const item of legacyCodes) {
    await writeFile(
      join(rolloutDir, `rollout-2026-05-20T10-${String(item.min).padStart(2, '0')}-00-${item.thread}.jsonl`),
      JSON.stringify({ type: 'session_meta', payload: { id: item.thread, cwd: shopDir } }) + '\n'
      + codexRolloutLine(sec(10, item.min + 1) * 1000, item.tokens),
    )
    await writeEffectRun(at.home, 'codex-worker', `20260520-10${String(item.min).padStart(2, '0')}00-${item.pid}`, {
      startedAt: sec(10, item.min), pid: item.pid, dir: shopDir, model: 'model-old',
    }, {
      'task.md': `旧活退出码 ${item.code}`,
      'exit': `${item.code} ${sec(10, item.min + 2)}`,
      'events.jsonl': JSON.stringify({ type: 'thread.started', thread_id: item.thread }) + '\n',
    })
  }

  // Antigravity 有 outcome.json 为 no_card：退出码 0 保留 no_card（不算没做完），非 0（1/3）改记 unfinished（算没做完）。
  const noCardCases = [
    { code: 0, pid: 811, min: 40, tokens: 9000, thread: '90000001-0000-4000-8000-000000000001' },
    { code: 1, pid: 812, min: 45, tokens: 8000, thread: '90000002-0000-4000-8000-000000000002' },
    { code: 3, pid: 813, min: 50, tokens: 7000, thread: '90000003-0000-4000-8000-000000000003' },
  ] as const
  for (const item of noCardCases) {
    await writeEffectRun(at.home, 'agy-worker', `20260520-10${String(item.min).padStart(2, '0')}00-${item.pid}`, {
      startedAt: sec(10, item.min), pid: item.pid, dir: shopDir, model: 'agy-m1',
    }, {
      'task.md': `无卡退出码 ${item.code}`,
      'exit': `${item.code} ${sec(10, item.min + 2)}`,
      'outcome.json': JSON.stringify({ version: 1, result: 'no_card', retries: 0 }),
      'events.jsonl': agyUsageLine(item.thread, sec(10, item.min + 1) * 1000, item.tokens, 0, 0, 1),
    })
  }

  const dispatch = new Dispatch({ home: at.home, now: () => now, inspectProcesses: async () => new Map() })
  const reader = new MonitorUsageReader(new URL('../../src/main/monitor-usage-worker.ts', import.meta.url), at.home)
  cleanups.push(() => reader.close())
  const groups = at.open(() => now, dispatch, 2000, 60, reader)

  const snap = (await groups.effect(7))!
  expect(snap.agents.codex.jobs).toBe(5)
  expect(snap.agents.codex.unfinished).toBe(3) // 143、124、1 算没做完；0 和 3 不算
  expect(snap.agents.antigravity.jobs).toBe(3)
  expect(snap.agents.antigravity.unfinished).toBe(2) // no_card 且退出码非 0（1、3）算没做完；0 不算

  const resultByTitle = new Map(snap.top.map(job => [job.title, job.result]))
  expect(resultByTitle.get('旧活退出码 0')).toBe('done')
  expect(resultByTitle.get('旧活退出码 3')).toBe('returned')
  expect(resultByTitle.get('旧活退出码 143')).toBe('unfinished')
  expect(resultByTitle.get('旧活退出码 124')).toBe('unfinished')
  expect(resultByTitle.get('旧活退出码 1')).toBe('unfinished')
  expect(resultByTitle.get('无卡退出码 0')).toBe('no_card')
  expect(resultByTitle.get('无卡退出码 1')).toBe('unfinished')
  expect(resultByTitle.get('无卡退出码 3')).toBe('unfinished')
})

it('项目总负责未指定上限时用默认值，未设总负责的项目沿用默认分工页的模型和上限', async () => {
  const at = await setup(), groups = at.open(), id = '12345678-0000-4000-8000-000000000002'
  const other = join(at.home, '资料册')
  await mkdir(other)
  // 左栏里已经有这个文件夹的群，这里还没有登记过。
  at.source.push({ key: 'dir:' + other, name: '资料册', chats: [{ dir: other, hidden: false }] })
  const key = await groups.registerProject(other, id, '岗位分工', { lead: { model: 'opus', effort: 'high' } })
  chosen.lead = { ...follow, model: 'sonnet', effort: 'low', context: 200000 }
  for (const group of [key, 'cg-1']) {
    expect(await groups.say(group, '问我')).toBe('ok')
    await until(() => expect(groups.count).toBe(0))
  }
  // 空闲时再说一句，不会因为和分工页不同而重开。
  expect(await groups.say(key, '问我')).toBe('ok')
  await until(() => expect(groups.count).toBe(0))
  const calls = await at.calls()
  expect(calls.map(call => call.args.join(' ').match(/--model (\S+) --effort (\S+)/u)?.slice(1))).toEqual([['opus', 'high'], ['sonnet', 'low']])
  expect(calls.map(call => call.limit)).toEqual(['150000', '200000'])
})

it('立项要求在后续新对话中保留，首项任务可从会话回执或群记录识别', async () => {
  const at = await setup([]), groups = at.open()
  const id = '12345678-0000-4000-8000-000000000001', note = '依据产品说明.md，' + '岗位分工'.repeat(800) + '本期不做推送'
  const key = await groups.registerProject(at.dir, id, note, {})
  expect((await groups.decisions())!.items).toEqual([])
  await groups.shutdown()
  const file = join(at.store, createHash('sha256').update(key).digest('hex').slice(0, 24) + '.jsonl')
  const extra = Array.from({ length: 13 }, (_, i) => JSON.stringify({ id: String(i), kind: 'note', from: 'claude', text: '要求' + i, at: Date.now() + i }))
  await appendFile(file, extra.join('\n') + '\n')
  const next = at.open(), text = '先制作样稿'
  expect(await next.registerProject(at.dir, id, note, {})).toBe(key)
  expect(await next.registered(at.dir)).toBe(true)
  expect(await next.registered(at.dir + '别处')).toBe(false)
  expect(await next.say(key, text, undefined, [], false, '', id)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  expect((await at.texts())[0]!.split(note)).toHaveLength(2)
  await until(() => expect(next.count).toBe(0))
  await next.shutdown()
  // 模拟已写入助手会话、尚未追加到群记录时退出。
  const rows = (await readFile(file, 'utf8')).trim().split('\n').filter(line => JSON.parse(line).id !== id)
  await writeFile(file, rows.join('\n') + '\n')
  for (let i = 0; i < 2; i++) {
    const restarted = at.open()
    expect(await restarted.say(key, text, undefined, [], false, '', id)).toBe('ok')
    const messages = (await restarted.chat(key))!.messages
    expect(messages.filter(m => m.id === id)).toHaveLength(1)
    expect(messages.filter(m => m.text === note)).toHaveLength(1)
    await restarted.shutdown()
  }
  expect(await at.texts()).toHaveLength(1)
})

it('5.44.0 升级只认带模型登记的项目和副本；旧群只供查重选址，不接活、不改文件', async () => {
  const at = await setup(), now = localAt(2026, 11, 12, 10), dir = join(at.home, '新')
  const old = 'cg-1', key = 'dir:' + dir, child = 'thing:新', stale = 'thing:旧'
  const copy = join(at.home, '旧副本'), store = at.store
  for (const path of [dir, copy, store, at.project]) await mkdir(path, { recursive: true })
  const index = join(store, 'groups.json'), auto = join(store, 'automations.json')
  await writeFile(index, JSON.stringify({
    [old]: { dir: at.dir, session: '旧', interrupted: { at: now - 500, runs: ['外部'] } },
    [stale]: { dir: copy, thing: { parent: old, title: '旧副本', copy, state: 'preparing', openedAt: now } },
    [key]: { dir, session: '新', models: { lead: { model: 'opus', effort: 'default' } } },
    [child]: { dir: join(dir, '副本'), thing: { parent: key, title: '新副本', state: 'open', openedAt: now } },
  }, null, 2))
  const rule = { id: '旧规则', time: '10:00', kind: 'say', text: '检查', paused: false, createdAt: 1 }
  await writeFile(auto, JSON.stringify([{ parent: old, since: 1, rule }, { parent: old, since: 1,
    rule: { ...rule, id: '中断', last: { at: now - 1, state: 'working', thing: stale } } }], null, 2))
  const hash = (key: string) => join(store, createHash('sha256').update(key).digest('hex').slice(0, 24))
  for (const k of [old, key, stale]) await writeGroupLog(store, k, [
    { id: '开始', at: now - 10, from: 'me', kind: 'say', text: '开始' },
    { id: '要求', at: now - 9, from: 'claude', kind: 'note', text: '记住这件事' },
    { id: '提问', at: now, from: 'claude', kind: 'ask', text: '继续吗？', options: ['继续', '先停'] },
  ])
  const untouched = [join(at.dir, '原文件'), join(copy, '原文件'), join(at.project, '旧.jsonl'), hash(old) + '.acceptance.json']
  for (const file of untouched) await writeFile(file, '原始内容\r\n')
  untouched.push(index, auto, hash(old) + '.jsonl', hash(stale) + '.jsonl')
  const bytes = () => Promise.all(untouched.map(path => readFile(path)))
  const before = await bytes()
  at.runs.push(run('外部', '旧', { dir, startedAt: now, lastAt: now }), run('已完成', '旧', { dir: at.dir, state: 'done', endedAt: now }))
  const groups = at.open(() => now)
  const usage = vi.fn(async () => undefined)
  Reflect.get(groups, 'options').usage = usage
  const check = vi.spyOn(groups as any, 'checkTask')
  await groups.resume()
  const list = (await groups.groups())!
  expect(list.groups.map(group => group.key)).toEqual([key, child])
  expect(list.hidden).toBe(true)
  expect(list.groups.filter(g => g.waiting).map(g => g.key)).toEqual([key])
  expect(at.onAsks.mock.lastCall![0].map((a: any) => a.project)).toEqual([key])
  expect((await groups.board())!.items.map(item => item.project)).toEqual([key])
  expect((await groups.decisions())!.items.map(item => item.project)).toEqual([key])
  expect((await groups.recap())!.todo.map(item => item.project)).toEqual([key])
  expect(await groups.detail('外部')).toBeNull()
  expect(await groups.stop('外部')).toBe('failed')
  expect(await groups.registered(at.dir)).toBe(true)
  expect(await groups.folders()).toEqual([at.dir, dir])
  at.source.length = 0
  expect(await groups.folders()).toEqual([at.dir, dir])
  expect((await groups.groups())!.groups.map(group => group.key)).toEqual([key, child])
  for (const hidden of [old, stale]) {
    expect(await groups.chat(hidden)).toBeNull()
    expect(await groups.say(hidden, '接着干')).toBe('failed')
    expect(await groups.judge(hidden, '开始', '标准', 'met')).toBe(false)
    expect(await groups.halt(hidden)).toBe(false)
    expect(await groups.dropThing(hidden)).toBe(false)
    expect(await groups.rules(hidden)).toBeNull()
    expect(await groups.runRule(hidden, rule.id)).toBeNull()
  }
  await groups.tick()
  await until(() => expect(usage.mock.calls.map(([request]) => request.key).sort()).toEqual([key, child].sort()))
  expect(check).toHaveBeenCalled()
  await groups.shutdown()
  expect(at.available).not.toHaveBeenCalled()
  expect(at.notify).not.toHaveBeenCalled()
  expect(at.stop).not.toHaveBeenCalled()
  expect(check.mock.calls.every(([k]) => k === key || k === child)).toBe(true)
  expect(await bytes()).toEqual(before)
})

it('只有 Claude 左栏记录、从没登记群时不提示隐藏了旧群', async () => {
  const at = await setup()
  await mkdir(at.store)
  await writeFile(join(at.store, 'groups.json'), '{}')
  expect(await at.open().groups()).toEqual({ at: expect.any(Number), roles: true, groups: [] })
})

it('立项记录缺失时重开进程沿用已有的项目专用分工文件', async () => {
  const at = await setup(), groups = at.open()
  expect(await groups.say('cg-1', '开始')).toBe('ok')
  const file = await until(async () => (await at.calls())[0]!.rolesFile)
  await until(() => expect(groups.count).toBe(0))
  await groups.shutdown()
  const raw = '{ "roles": { "codex-review": { "model": "gemini-demo" } } }\n'
  await writeFile(file, raw)
  expect(await at.open().say('cg-1', '继续')).toBe('ok')
  expect(await readFile(file, 'utf8')).toBe(raw)
})

it('每日小结记住超过 64 天都没有本项目的结果，新增项目后重新归属', async () => {
  const at = await setup(), groups = at.open(() => localAt(2026, 4, 12, 10))
  const days = Array.from({ length: 70 }, (_, i) => new Date(Date.UTC(2026, 3, 11 - i)).toISOString().slice(0, 10))
  const dir = join(at.home, '另一个')
  await mkdir(dir)
  const runsOn = vi.fn(async (day: string) => [run(day, '其他', { state: 'done', dir })])
  Object.assign(Reflect.get(groups, 'options').dispatch, { days: async () => days, runsOn })
  expect((await groups.recap())!.older).toBeUndefined()
  expect((await groups.recap())!.older).toBeUndefined()
  expect(runsOn).toHaveBeenCalledTimes(days.length)
  await groups.registerProject(dir, '编号', '立项书', {})
  expect((await groups.recap())!.older).toBe(days[0])
})

it('逐个拒绝旧群和旧副本的调度动作，包括只拿附件编号的预览和打开', async () => {
  const at = await setup(), groups = at.open(), parent = 'cg-1', child = 'thing:旧'
  const index = await Reflect.get(groups, 'index').call(groups)
  index[child] = { dir: at.dir, thing: { parent, title: '旧副本', state: 'open', openedAt: 1 } }
  const keys = [parent, child]
  const files = await Promise.all(keys.map(key => groups.attach(key, { name: '图.png', bytes: PNG_HEAD })))
  delete index[parent].models
  await writeFile(join(at.store, 'groups.json'), JSON.stringify(index))
  // 只排除已知不接收项目或附件的动作，新增动作即使参数改名也必须明确归类。
  const methods = async (file: string, bridge: string, excluded: string[]) => {
    const body = (await readFile('src/shared/' + file + '.ts', 'utf8')).split('export interface ' + bridge + ' {')[1]!.split('\n}')[0]!
    return [...body.matchAll(/^\s+(\w+)\??\s*[(:]/gmu)].map(m => m[1]!).filter(name => !excluded.includes(name)).sort()
  }
  const actions = await methods('dispatch', 'DispatchBridge', ['previews', 'committee', 'groups', 'board', 'decisions', 'recap', 'effect',
    'listen', 'stopListening', 'onHearing', 'roles', 'setRole', 'detail', 'stop'])
  const previewActions = await methods('preview', 'PreviewBridge', ['onChange'])
  for (const [i, key] of keys.entries()) {
    const file = files[i]!
    if (typeof file === 'string') throw new Error(file)
    const draft = { kind: 'say' as const, text: '检查', time: '10:00' }
    const checks = {
      preview: [() => groups.preview(file.id), null], openFile: [() => groups.openFile(file.id), false],
      chat: [() => groups.chat(key), null], say: [() => groups.say(key, '继续'), 'failed'],
      judge: [() => groups.judge(key, '开始', '标准', 'met'), false], halt: [() => groups.halt(key), false],
      compact: [() => groups.compact(key), 'failed'], attach: [() => groups.attach(key, { name: '图.png', bytes: PNG_HEAD }), 'failed'],
      openResult: [() => groups.openResult(key, '消息', 0), false], discard: [() => groups.discard(key, file.id), false],
      openThing: [() => groups.openThing(key, '检查'), { state: 'failed' }],
      mergeThing: [() => groups.mergeThing(key, '版本', '合并'), { state: 'failed' }], dropThing: [() => groups.dropThing(key), false],
      changes: [() => groups.changes(key), null], changeText: [() => groups.changeText(key, '位置', '文件'), null],
      commitChanges: [() => groups.commitChanges(key, '位置', ['文件'], '版本', '提交'), { state: 'failed' }],
      rules: [() => groups.rules(key), null], saveRule: [() => groups.saveRule(key, draft), null],
      pauseRule: [() => groups.pauseRule(key, '规则', true), null], removeRule: [() => groups.removeRule(key, '规则'), null],
      runRule: [() => groups.runRule(key, '规则'), null],
    } as const
    expect(Object.keys(checks).sort(), '新增调度动作要补旧群拒绝断言').toEqual(actions)
    const reopened = at.open()
    expect(await reopened.preview(file.id)).toBeNull()
    expect(await reopened.openFile(file.id)).toBe(false)
    for (const [name, [call, denied]] of Object.entries(checks)) expect.soft(await call(), name).toEqual(denied)
    expect(await groups.previewDirectory(key)).toBeNull()
    const previews = new Previews({ directory: k => groups.previewDirectory(k), window: () => undefined, home: at.home, store: at.store,
      environment: async () => ({}), openPath: at.openPath, imageFromPng: vi.fn() })
    const previewChecks = { read: [await previews.read(key), null], start: [await previews.start(key), false], stop: [await previews.stop(key), false],
      openFile: [await previews.openFile(key, 0), false], capture: [await previews.capture(key, { x: 0, y: 0, width: 1, height: 1 }), null] }
    expect(Object.keys(previewChecks).sort(), '新增预览动作要补旧群拒绝断言').toEqual(previewActions)
    for (const [name, [value, denied]] of Object.entries(previewChecks)) expect(value, name).toEqual(denied)
  }
  expect(at.openPath).not.toHaveBeenCalled()
  expect(at.previewImage).not.toHaveBeenCalled()
})
