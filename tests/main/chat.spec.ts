import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createHash, randomUUID } from 'node:crypto'
import { appendFile, chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { nextStep } from '../fixtures/claude-next-step.ts'
import { command } from '../command.ts'
import { waitingQuestion } from '../../src/renderer/workbench/monitor/autoloop-messages.ts'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import { MONITOR_READ_MAX } from '../../src/renderer/workbench/monitor/model.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { GenerationMonitor, logIdentity, readGenerationSlice } from '../../src/main/generation-monitor.ts'
import { pinCodexHome } from '../../src/main/codex-home-grant.ts'
import { ChatCli } from '../../src/main/chat-cli.ts'
import { ChatSessions } from '../../src/main/chat-sessions.ts'
import { ChatMonitor, chatQuit } from '../../src/main/chat.ts'
import type { ChatAgent, ChatTask } from '../../src/shared/chat.ts'
import { selectCodexHome, standaloneFixture } from './monitor-standalone-fixture.ts'
import { decisionContent } from '../../src/shared/chat-decision.ts'
import { stoppedDecisionText } from '../../src/shared/failure-text.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { stoppedFailure } from '../../src/renderer/workbench/monitor/finished.ts'
import { CHAT_TEXT_LIMIT } from '../../src/shared/chat.ts'

vi.mock('../../src/main/login-shell-environment.ts', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/main/login-shell-environment.ts')>(),
  probeLoginShell: async () => ({ inspected: true, values: { PATH: '/测试/bin' } }),
}))

const fixtureCli = String.raw`
const fs = require('node:fs'), path = require('node:path')
const args = process.argv.slice(2), home = process.env.HOME
const claude = path.basename(process.argv[1]) === 'claude'
const note = (file, data) => fs.appendFileSync(path.join(home, file), JSON.stringify(data) + '\n')
const read = (name, fallback) => { try { return fs.readFileSync(path.join(home, name), 'utf8') } catch { return fallback } }
const emit = data => process.stdout.write(JSON.stringify(data) + '\n')
if (args[0] === 'auth' || args[0] === 'login') {
  note('checks', {args,cwd:process.cwd(),env:process.env})
  const local = path.join(process.cwd(), args[0])
  console.log(fs.existsSync(local) ? fs.readFileSync(local, 'utf8') : read(args[0], claude ?
    '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"private@example.test"}' : 'Logged in using ChatGPT'))
} else if (args[0] === 'agents') {
  if (args.join(' ') !== 'agents --json') process.exit(2)
  note('occupancyChecks', args)
  console.log(read('agents', '[]'))
} else {
  let text = ''
  process.stdin.setEncoding('utf8')
  process.stdin.on('data', chunk => text += chunk)
  process.stdin.on('end', () => {
    note('calls', {pid: process.pid, args, text, cwd: process.cwd(), env: process.env})
    const scenario = read('scenario', 'ok')
    const id = claude ? args.at(-1) : args.includes('resume') ? args.at(-2) : 'aaaaaaaa-1111-2222-3333-0123456789ab'
    if (scenario === 'writer') { console.error('thread already has an active writer'); process.exit(1) }
    if (scenario === 'early-exit') process.exit(1)
    const turn = claude ? {type:'assistant',message:{role:'assistant',content:[{type:'text',text:'ok'}]}} : {type:'turn.started'}
    if (scenario === 'turn-only') { emit(turn); process.exitCode=1; return }
    emit(claude ? {type:'system',subtype:'init',session_id:id} : {type:'thread.started',thread_id:id})
    if (scenario === 'crash') { setTimeout(() => process.kill(process.pid, 'SIGKILL'), 10); return }
    if (scenario === 'hook-error') {
      emit({type:'system',subtype:'hook_started',session_id:id})
      emit({type:'system',subtype:'hook_response',session_id:id})
      emit({type:'user',message:{role:'user',content:'earlier prompt'}})
      emit({type:'assistant',error:'authentication_failed',message:{role:'assistant',content:'Not logged in'}})
      emit({type:'assistant',message:{role:'assistant',model:'<synthetic>',content:[{type:'text',text:'Not logged in'}]}})
      emit({type:'result',is_error:true,subtype:'error_during_execution',result:'not logged in'})
      return
    }
    if (scenario === 'ack-gate') {
      const tick = setInterval(() => {
        if (!fs.existsSync(path.join(home,'release'))) return
        clearInterval(tick)
        emit(claude ? {type:'user',message:{role:'user',content:[{type:'text',text}]},session_id:id} : turn)
        setTimeout(() => process.exit(2), 10)
      }, 10)
      return
    }
    if (scenario === 'grandchild') {
      note('leader',process.pid)
      const tool = require('node:child_process').spawn(process.execPath, ['-e', [
        "const fs=require('node:fs'),path=require('node:path');",
        "const log=(name,v)=>fs.appendFileSync(path.join(process.env.HOME,name),JSON.stringify(v)+'\\n');",
        "process.on('SIGINT',()=>log('groupSignals','SIGINT'));process.on('SIGTERM',()=>log('groupSignals','SIGTERM'));",
        "log('grandpid',process.pid);process.stdout.write('ready');setInterval(()=>{},100)"
      ].join('')], {stdio:['ignore','pipe','ignore']})
      tool.stdout.once('data', () => emit(turn))
      setInterval(() => {}, 100); return
    }
    emit(turn)
    if (scenario === 'crash-after-delivery') { setTimeout(() => process.kill(process.pid, 'SIGKILL'), 10); return }
    if (scenario === 'result-then-hang' || scenario === 'failure-then-hang') {
      emit(scenario === 'result-then-hang' ? {type:'turn.completed'} : {type:'turn.failed',error:{message:'quota exceeded'}})
      setInterval(() => {}, 100); return
    }
    if (scenario === 'inherited-pipe') {
      process.on('SIGINT', () => {})
      process.on('SIGTERM', () => {})
      const holder = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 12_000)'],
        {detached:true,stdio:['ignore',1,2]})
      holder.unref()
      note('holder',{pid:holder.pid,leader:process.pid})
      setInterval(() => {}, 100); return
    }
    if (scenario === 'oversize') {
      process.stdout.write('x'.repeat(1024 * 1024 + 20) + '\n')
      process.stderr.write('y'.repeat(1024 * 1024 + 20))
    }
    if (scenario === 'wait' || scenario === 'wait-int') {
      process.on('SIGINT', () => { note('signals', 'SIGINT'); if (scenario === 'wait-int') process.exit() })
      process.on('SIGTERM', () => { note('signals', 'SIGTERM'); process.exit() })
      note('ready', id)
      setInterval(() => {}, 100)
    } else if (['quota', 'permission', 'signed-out'].includes(scenario)) {
      const msg = {quota:'usage_limit_reached',permission:'permission denied','signed-out':'not logged in'}[scenario]
      emit(claude ? {type:'result',is_error:true,subtype:'error_during_execution',result:msg} : {type:'turn.failed',error:{message:msg}})
    } else {
      emit(claude ? {type:'result',is_error:false,subtype:'success',session_id:id,result:'test body is private'} : {type:'turn.completed'})
    }
  })
}
`
const cleanups: (() => Promise<void>)[] = []
const grace = 100, termGrace = 80
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0)) await cleanup() })
const jsonl = (...records: unknown[]) => records.map(x => JSON.stringify(x)).join('\n') + '\n'
const askedAt = Date.now() - 60_000
const digest = (question: string, options: string[] = []) => createHash('sha256').update(decisionContent(question, options)).digest('hex')
const codexQuestion = { type: 'event_msg', timestamp: askedAt, payload: { type: 'agent_message', message_id: 'ask', message: '还要继续吗？' } }
const claudeQuestion = (id: string, cwd: string) => ({ type: 'assistant', uuid: 'ask', timestamp: askedAt, cwd, sessionId: id,
  message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '还要继续吗？' }] } })
const approvalDigest = (input: object) => createHash('sha256').update(JSON.stringify(input)).digest('hex')
async function fixture(timeout?: number, stopGrace = termGrace) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'chat-spec-')))
  const cwd = join(home, 'project with spaces')
  const codex = join(home, 'codex-app/codex')
  const claude = join(home, 'Library/Application Support/Claude/claude-code/2.1.334/abcd/claude.app/Contents/MacOS/claude')
  const root = join(home, '.another-codex')
  const date = new Date()
  const rolls = join(root, 'sessions', String(date.getFullYear()), String(date.getMonth()+1).padStart(2,'0'), String(date.getDate()).padStart(2,'0'))
  const projects = join(home, '.claude/projects/project')
  const cid = randomUUID(), kid = randomUUID()
  const cfile = join(projects, cid + '.jsonl'), kfile = join(rolls, 'rollout-timestamp-' + kid + '.jsonl')
  for (const dir of [cwd, rolls, projects, dirname(claude), dirname(codex), join(home, '.local/bin')]) await mkdir(dir, {recursive:true})
  for (const script of [claude, codex]) command(script, '#!' + process.execPath + '\n// ' + basename(script) + '\n' + fixtureCli)
  await symlink(codex, join(home, '.local/bin/codex'))
  await writeFile(join(home, 'rollouts'), rolls)
  await writeFile(kfile, jsonl({type:'session_meta', timestamp:askedAt-1, payload:{id:kid,cwd}}, codexQuestion, {type:'event_msg',payload:{type:'task_complete'}}))
  await writeFile(cfile, jsonl({type:'user',cwd,sessionId:cid}, claudeQuestion(cid,cwd)))
  const proxies = Object.fromEntries(['http_proxy','https_proxy','all_proxy','no_proxy','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY'].map(k => [k,'test-' + k]))
  const source = { ...proxies, PATH:cwd, CODEX_HOME:root, OPENAI_API_KEY:'secret', ANTHROPIC_API_KEY:'secret', OTHER_API_KEY:'secret',
    AUTOLOOP_OWNER:'secret', NODE_OPTIONS:'--invalid-option', ANTHROPIC_BASE_URL:'test', CODEX_TEST:'secret', LANG:'C' }
  const monitor = new GenerationMonitor(undefined, source, home)
  const cli = new ChatCli(home, source, home)
  const sessions = new ChatSessions(() => monitor)
  const tasks = new Map<string,ChatTask>()
  const chat = new ChatMonitor(sessions,cli,t => tasks.set(t.taskId,t),timeout,grace,stopGrace)
  cleanups.push(async () => { await chat.shutdown(); monitor.close(); await rm(home, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 }) })
  const state = await chat.state()
  const id = (agent: ChatAgent) => agent + ':' + (agent === 'codex' ? kfile : cfile)
  const behave = (scenario: string) => writeFile(join(home, 'scenario'), scenario)
  const files = new Map(monitor.discovered)
  const make = (agent: ChatAgent, path = agent === 'codex' ? kfile : cfile,
    offset = Buffer.byteLength(agent === 'codex' ? jsonl({ type: 'session_meta', timestamp: askedAt - 1, payload: { id: kid, cwd } })
      : jsonl({ type: 'user', cwd, sessionId: cid }))) => {
    const identity = logIdentity((monitor.discovered.get(path) ?? files.get(path))!)
    return { choice: 'continue' as const, mode: 'resume' as const, sessionId: agent + ':' + path, requestId: randomUUID(),
      decision: { kind: 'question' as const, id: `${identity}:assistant:byte:${offset}:0`, at: askedAt, digest: digest('还要继续吗？') } }
  }
  const records = async (file: string) => (await readFile(join(home,file),'utf8')).trim().split('\n').map(line => JSON.parse(line))
  async function terminal(taskId: string) {
    await vi.waitFor(() => expect(tasks.get(taskId)?.endedAt).toBeDefined(), {interval:10, timeout:4500})
    return tasks.get(taskId)!
  }
  return {home,cwd,codex,claude,cli,root,chat,monitor,state,make,behave,records,terminal,id,cid,kid,cfile,kfile,rolls,projects,proxies,tasks}
}

describe('chat with local fixture CLIs', () => {
  it('检查 CLI 期间撤权，快捷回复状态不打开旧目录锁', async () => {
    const f = await fixture()
    const root = join(f.home, 'worker')
    const path = join(root, f.kfile.slice(f.root.length))
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, await readFile(f.kfile))
    f.monitor.setExtraHomes([pinCodexHome(root)])
    const available = f.cli.available.bind(f.cli)
    vi.spyOn(f.cli, 'available').mockImplementation(async (...args) => {
      const result = await available(...args)
      f.monitor.setExtraHomes([])
      return result
    })
    const probe = vi.spyOn(f.cli, 'codexLocks')
    const result = await f.chat.state(['codex:' + path])
    expect(probe.mock.calls.flatMap(([paths]) => paths)).toEqual([])
    expect(result.targets).toMatchObject([{ canResume: false, reason: 'missing' }])
  })

  it.each(['短日志', '超长日志跳读'])('%s的会话头晚到时，总览、对话和快捷回复使用同一条问题记录', async mode => {
    const f = await fixture()
    const id = f.id('codex')
    const prefix = mode === '短日志' ? '' : ('{}'.padEnd(100_000 - 1) + '\n').repeat(Math.ceil(MONITOR_READ_MAX / 100_000) + 1)
    const suffix = ':assistant:byte:' + Buffer.byteLength(prefix) + ':0'
    const payload = { type: 'agent_message', message: codexQuestion.payload.message }
    await writeFile(f.kfile, prefix + jsonl({ ...codexQuestion, payload }, { type: 'event_msg', payload: { type: 'task_complete' } }))
    const bridge = {
      files: async () => (await f.monitor.files(new Date(), [id])).filter(log => log.path === f.kfile),
      read: (path: string, offset: number, max: number) => readGenerationSlice(path, offset, max, [f.rolls]),
      readText: async () => null,
    }
    const cursors = new Map<string, LogCursor>()
    const [log] = await bridge.files()
    const conversation = createConversationCursor(id, log!)
    const summary = async () => (await pollMonitor(bridge, cursors, Date.now())).sessions[0]!
    const first = await summary()
    const before = await pollConversation(bridge, conversation)
    expect.soft(first.decisionMessage?.id).toBe(log!.identity + suffix)
    if (mode === '超长日志跳读') {
      expect(before.limited).toBe(true)
      expect(before.messages.at(-1)?.id).toBe(log!.identity + suffix)
    }
    await appendFile(f.kfile, jsonl({ type: 'session_meta', payload: { id: f.kid, cwd: f.cwd, source: 'cli' } }))
    const decision = (await summary()).decisionMessage!
    const message = (await pollConversation(bridge, conversation)).messages.at(-1)!
    expect.soft(decision.id).toBe(first.decisionMessage?.id)
    expect.soft(message.id).toBe(decision.id)
    const input = f.make('codex')
    const sent = await f.chat.send({ ...input, decision: { ...input.decision, id: message.id } })
    expect(sent).toMatchObject({ ok: true })
    if (sent.ok) expect((await f.terminal(sent.task.taskId)).phase).toBe('done')
  })

  it('3,200,486 字节日志的唯一会话头和用户新回合都在中段，四处认领同一末问', async () => {
    const f = await fixture()
    const sessionId = f.id('codex')
    const question = '现在发布吗？'
    const user = (message: string, turn_id: string) => jsonl({ type: 'event_msg', payload: { type: 'user_message', message, turn_id } })
    const first = user('Agent 自动化中台按规则「日报」把这件活派给你。', '1')
    const middle = jsonl({ type: 'session_meta', payload: { id: f.kid, source: 'cli', cwd: f.cwd } }) + user('我来继续检查', '2')
    const end = jsonl({ type: 'event_msg', timestamp: askedAt, payload: { type: 'agent_message', message: question } },
      { type: 'event_msg', payload: { type: 'task_complete' } })
    const size = 3_200_486
    const pad = (bytes: number) => '{}'.padEnd(bytes - 1) + '\n'
    const block = pad(400_000)
    const blocks = [block, block, block, block, middle, block, block, block,
      pad(size - 7 * 400_000 - Buffer.byteLength(first + middle + end)), end]
    const bridge = {
      files: async () => (await f.monitor.files(new Date(), [sessionId])).filter(log => log.path === f.kfile),
      read: (path: string, offset: number, max: number) => readGenerationSlice(path, offset, max, [f.rolls]),
      readText: async () => null,
    }
    const logs = new Map<string, LogCursor>()
    const poll = async (cursors = logs) => (await pollMonitor(bridge, cursors, Date.now())).sessions[0]!
    await writeFile(f.kfile, first)
    expect((await poll()).hubDispatched).toBe(true)
    for (const part of blocks) { await appendFile(f.kfile, part); await poll() }
    const [log] = await bridge.files()
    expect(log!.size).toBe(size)
    const decisionId = log!.identity + ':assistant:byte:' + (size - Buffer.byteLength(end)) + ':0'
    const cold = new Map<string, LogCursor>()
    for (const session of [await poll(), await poll(cold)]) {
      expect(session.decisionMessage).toMatchObject({ id: decisionId, text: question, at: askedAt })
      expect.soft(waitingQuestion(session, session.decisionMessage!)).toBe(true)
    }
    expect(cold.get(f.kfile)?.draft.codexEntryScan).toBe('complete')
    const view = await pollConversation(bridge, createConversationCursor(sessionId, log!), log)
    expect(view.limited).toBe(true)
    const message = view.messages.at(-1)!
    expect.soft(message.id).toBe(decisionId)
    const result = await f.chat.send({ ...f.make('codex'), decision: {
      kind: 'question', id: message.id, at: message.at, digest: digest(message.text),
    } })
    expect(result).toMatchObject({ ok: true })
    if (result.ok) expect((await f.terminal(result.task.taskId)).phase).toBe('done')
  })

  it.each(['跨边界副本', '扫描超限的跨边界副本', '扫描超限的同编号跨边界副本', '中段会话头超限', '点击时补头'])('%s仍能用窗口所见的问题快捷回复', async mode => {
    const f = await fixture()
    const id = f.id('codex')
    const header = jsonl({ type: 'session_meta', payload: { id: f.kid, cwd: f.cwd, source: 'cli' } })
    const block = '{}'.padEnd(99_999) + '\n'
    const message = '现在发布吗？'
    const sameItem = mode.includes('同编号')
    const itemId = sameItem ? { item_id: 'ask' } : {}
    const first = jsonl({ type: 'response_item', timestamp: askedAt, payload: {
      type: 'message', role: 'assistant', ...itemId, content: [{ type: 'output_text', text: message }] } })
    const prefix = mode.endsWith('跨边界副本') ? header + block.repeat(mode.startsWith('扫描超限') ? 220 : 16)
      : mode === '中段会话头超限' ? block.repeat(16) + header + block.repeat(200) : ''
    const gap = mode.endsWith('跨边界副本') ? first + block.repeat(15) : ''
    await writeFile(f.kfile, prefix + gap + jsonl({ type: 'event_msg', timestamp: askedAt + (gap ? 100 : 0),
      payload: { type: 'agent_message', message, ...itemId } }, { type: 'event_msg', payload: { type: 'task_complete' } }))
    const bridge = {
      files: async () => (await f.monitor.files(new Date(), [id])).filter(log => log.path === f.kfile),
      read: (path: string, offset: number, max: number) => readGenerationSlice(path, offset, max, [f.rolls]),
      readText: async () => null,
    }
    const cursors = new Map<string, LogCursor>()
    let snapshot = await pollMonitor(bridge, cursors, Date.now())
    for (let i = 0; snapshot.sessions[0]?.codexEntryUnconfirmed && i < 30; i++) snapshot = await pollMonitor(bridge, cursors, Date.now())
    expect(snapshot.sessions[0]?.codexEntryUnconfirmed).toBeUndefined()
    const decision = snapshot.sessions[0]!.decisionMessage!
    const log = (await bridge.files())[0]!
    if (mode === '点击时补头') await appendFile(f.kfile, header)
    else {
      const view = await pollConversation(bridge, createConversationCursor(id, log), log, cursors.get(f.kfile)?.windowHistory)
      expect.soft(view.messages.at(-1)).toMatchObject({ id: decision.id, at: decision.at })
    }
    const expected = log.identity + ':assistant:byte:' + Buffer.byteLength(prefix) + ':0'
    expect.soft(decision).toMatchObject({ id: expected, at: askedAt })
    const request = { ...f.make('codex'), decision: { kind: 'question' as const, id: decision.id, at: decision.at, digest: digest(message) } }
    for (const mismatch of [{ id: 'other' + expected }, { at: askedAt - 1 }, { digest: digest('其他问题？') }]) {
      expect(await f.chat.send({ ...request, requestId: randomUUID(), decision: { ...request.decision, ...mismatch } })).toMatchObject({ error: 'stale' })
    }
    const sent = await f.chat.send(request)
    expect(sent).toMatchObject({ ok: true })
    if (sent.ok) expect((await f.terminal(sent.task.taskId)).phase).toBe('done')
  })

  it('passes exact resume argv, stdin, cwd and allowlisted environment for both agents', async () => {
    const f = await fixture()
    await writeFile(join(f.root, 'config.toml'), '[sandbox_workspace_write]\nnetwork_access = true\n')
    for (const agent of ['codex','claude'] as const) {
      const text = '继续'
      const reply = await f.chat.send(f.make(agent))
      expect(reply.ok).toBe(true)
      if (!reply.ok) throw Error(reply.error)
      expect((await f.terminal(reply.task.taskId)).phase).toBe('done')
      const call = (await f.records('calls')).at(-1)
      expect(reply.task.pid).toBe(call.pid)
      expect(call.cwd).toBe(f.cwd)
      expect(call.text).toBe(text)
      const bin = agent === 'codex' ? f.codex : f.claude
      const binDirs = [join(f.home, '.local/bin'), join(f.home, 'opt/homebrew/bin'), join(f.home, 'usr/local/bin')]
      const paths = [...(agent === 'codex' ? [binDirs[0]!] : []), dirname(await realpath(bin)), '/测试/bin', ...binDirs, '/usr/bin','/bin','/usr/sbin','/sbin']
      const expectedEnv = { HOME:f.home, USER:userInfo().username, LANG:'en_US.UTF-8', TMPDIR:'/tmp', PATH:[...new Set(paths)].join(':'),
        ...f.proxies, ...(agent === 'codex' && {CODEX_HOME:f.root}) }
      expect(f.cli.environment(agent, agent === 'codex' ? f.root : join(f.home,'.claude'), await f.cli.discover(agent))).toEqual(expectedEnv)
      // CoreFoundation may initialize this variable inside Node even when exec starts with an empty environment.
      const encoding = execFileSync(process.execPath,['-p',"process.env.__CF_USER_TEXT_ENCODING || ''"],{env:{},encoding:'utf8'}).trim()
      expect(call.env).toEqual({...expectedEnv, ...(encoding && {__CF_USER_TEXT_ENCODING:encoding})})
      expect((await f.records('checks')).at(-1)).toEqual({args:[agent === 'codex' ? 'login' : 'auth','status'],cwd:call.cwd,env:call.env})
      expect(call.args).toEqual(agent === 'codex' ? ['-a','never','-c','sandbox_workspace_write.writable_roots=[]','-c','sandbox_workspace_write.network_access=false','exec','-s','workspace-write','-C',f.cwd,'--json','resume',f.kid,'-'] :
        ['-p','--permission-mode','acceptEdits','--permission-prompts','none','--input-format','text','--output-format','stream-json','--verbose',
          '--resume', f.cid])
    }
  })

  it('sends and observes through the bundled preload while the main window is hidden', async () => {
    const f = await fixture()
    const app = await standaloneFixture(f.home)
    try {
      const bridge = app.bridge.chat!
      const pushes: ChatTask[] = []
      const unsubscribe = bridge.subscribe(task => pushes.push(task))
      await bridge.state()
      const r = await bridge.send(f.make('claude'))
      if (!r.ok) throw Error(r.error)
      app.window.close()
      expect(app.window.hidden).toBe(true)
      expect(app.quit).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(pushes.some(t => t.phase === 'sent')).toBe(true))
      await vi.waitFor(() => expect(pushes.at(-1)?.phase).toBe('done'))
      unsubscribe()
      const count = pushes.length
      await bridge.send(f.make('claude'))
      await vi.waitFor(async () => expect((await bridge.state()).tasks.filter(t=>t.phase==='done').length).toBe(2))
      expect(pushes).toHaveLength(count)
    } finally { app.dispose() }
  })

  it.each(['answered', 'replaced'] as const)('blocks the old question after it was %s outside the monitor', async scenario => {
    const f = await fixture()
    const request = f.make('claude')
    const reply = { ...claudeQuestion(f.cid, f.cwd), uuid: 'next', message: { role: 'assistant', stop_reason: 'end_turn',
      content: [{ type: 'text', text: scenario === 'answered' ? '设置好了。' : '保留几份备份？' }] } }
    await appendFile(f.cfile, jsonl({ type: 'user', sessionId: f.cid, message: { content: '3 次' } }, reply))
    expect(await f.chat.send(request)).toEqual({ ok: false, error: 'stale' })
    await expect(f.records('calls')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rechecks log generation after the occupancy probe and before spawn', async () => {
    const f = await fixture()
    vi.spyOn(f.cli, 'occupancy').mockImplementationOnce(async () => {
      await appendFile(f.kfile, jsonl({ type: 'event_msg', payload: { type: 'turn_aborted' } }))
      return undefined
    })
    expect(await f.chat.send(f.make('codex'))).toEqual({ ok: false, error: 'busy' })
    expect(await f.chat.send(f.make('codex'))).toEqual({ ok: false, error: 'stale' })
    await expect(f.records('calls')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('accepts a turn-end question at 24 hours and rechecks expiry before launch', async () => {
    const f = await fixture()
    const send = () => f.chat.send(f.make('codex'))
    const boundary = askedAt + 24 * 60 * 60_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(boundary)
    const sent = await send()
    expect(sent.ok && (await f.terminal(sent.task.taskId)).phase).toBe('done')
    vi.spyOn(f.cli, 'occupancy').mockImplementationOnce(async () => {
      clock.mockReturnValue(boundary + 1)
      return undefined
    })
    expect(await send()).toEqual({ ok: false, error: 'stale' })
    expect(await send()).toEqual({ ok: false, error: 'stale' })
    expect(await f.records('calls')).toHaveLength(1)
  })

  it.each(['unanswered', 'tool result', 'aborted'] as const)('validates the actual Codex approval call: %s', async scenario => {
    const f = await fixture()
    const call = { type: 'response_item', timestamp: askedAt, payload: { type: 'function_call', name: 'request_user_input', call_id: 'approve', arguments: '{}' } }
    const events: unknown[] = [call]
    if (scenario === 'tool result') events.push({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'approve', output: 'ok' } })
    if (scenario === 'aborted') events.push({ type: 'event_msg', payload: { type: 'turn_aborted' } })
    await writeFile(f.kfile, jsonl({ type: 'session_meta', payload: { id: f.kid, cwd: f.cwd } }, ...events))
    const decision = { kind: 'approval', id: 'approve', at: askedAt, digest: approvalDigest({}) }
    const reply = await f.chat.send({ ...f.make('codex'), decision })
    expect(reply).toEqual({ ok: false, error: 'invalid' })
    await expect(f.records('calls')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('shares one Claude occupancy snapshot per poll and checks again for a send', async () => {
    const f = await fixture()
    const second = randomUUID()
    const path = join(f.projects, second + '.jsonl')
    await writeFile(path, jsonl(claudeQuestion(second, f.home)))
    await f.chat.state()
    const ids = [f.id('claude'), 'claude:' + path]
    expect((await f.chat.state(ids)).targets?.map(target => target.canResume)).toEqual([true, true])
    expect(await f.records('occupancyChecks')).toHaveLength(1)
    await writeFile(join(f.home, 'agents'), JSON.stringify([{ sessionId: second }]))
    expect((await f.chat.state(ids)).targets?.map(target => target.reason)).toEqual([undefined, undefined])
    expect(await f.records('occupancyChecks')).toHaveLength(1)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5001)
    expect((await f.chat.state(ids)).targets?.map(target => target.reason)).toEqual([undefined, 'open-elsewhere'])
    await writeFile(join(f.home, 'agents'), JSON.stringify([{ sessionId: f.cid }]))
    expect(await f.chat.send(f.make('claude'))).toEqual({ ok: false, error: 'open-elsewhere' })
    expect(await f.records('occupancyChecks')).toHaveLength(3)
  })

  it('returns a missing target beside a resumable one in a batch after discovery expires', async () => {
    const f = await fixture()
    await rm(f.kfile)
    await f.chat.state()
    expect((await f.chat.state([f.id('codex'), f.id('claude')])).targets).toMatchObject([
      { sessionId: f.id('codex'), canResume: false, reason: 'missing' }, { sessionId: f.id('claude'), canResume: true },
    ])
  })

  it('sends only the selected option from the latest log and rejects changed content with the same ID and timestamp', async () => {
    const f = await fixture()
    const question = '重试 3 次还是 5 次？'
    const set = (text: string) => writeFile(f.cfile, jsonl({ ...claudeQuestion(f.cid, f.cwd), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } }))
    await set(question)
    await f.monitor.files(new Date(), [f.id('claude')])
    const base = f.make('claude', f.cfile, 0)
    const make = (choice: number | 'continue') => ({ ...base, requestId: randomUUID(), choice,
      decision: { ...base.decision, digest: digest(question, ['3 次', '5 次']) } })
    for (const choice of ['continue', 2, -1, 0.5] as const) expect(await f.chat.send(make(choice))).toEqual({ ok: false, error: 'invalid' })
    expect(await f.chat.send({ ...make(0), text: '覆盖正文' })).toEqual({ ok: false, error: 'invalid' })
    const sent = await f.chat.send(make(1))
    expect(sent.ok && (await f.terminal(sent.task.taskId)).phase).toBe('done')
    await set('备份重试 3 次还是 5 次？')
    expect(await f.chat.send(make(1))).toEqual({ ok: false, error: 'stale' })
    await set('重试 3 次还是 7 次？')
    expect(await f.chat.send(make(1))).toEqual({ ok: false, error: 'stale' })
    expect((await f.records('calls')).map(c => c.text)).toEqual(['5 次'])
  })

  it('checks project supersession immediately before spawn, even when the original file did not change', async () => {
    const f = await fixture()
    const second = randomUUID()
    vi.spyOn(f.cli, 'occupancy').mockImplementationOnce(async () => {
      await writeFile(join(f.projects, second + '.jsonl'), jsonl({ ...claudeQuestion(second, f.cwd), timestamp: askedAt + 500 }))
      return undefined
    })
    expect(await f.chat.send(f.make('claude'))).toEqual({ ok: false, error: 'stale' })
    await expect(f.records('calls')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['AskUserQuestion', 'ExitPlanMode', 'mcp__ccd_turn__wrap_up'])('blocks a forged turn-end answer alongside %s', async name => {
    const f = await fixture()
    const row = claudeQuestion(f.cid, f.cwd)
    await writeFile(f.cfile, jsonl({ ...row, message: { ...row.message, content: [...row.message.content,
      { type: 'tool_use', id: 'native', name, input: { ask: '选择下一项' } }] } }))
    await f.monitor.files(new Date(), [f.id('claude')])
    const available = vi.spyOn(f.cli, 'available')
    const refused = await f.chat.send(f.make('claude', f.cfile, 0))
    expect(available).not.toHaveBeenCalled()
    expect(refused).toEqual({ ok: false, error: 'stale' })
    await expect(f.records('calls')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('上一回合下一步缺少回执时仍可快捷回复新回合末问', async () => {
    const f = await fixture()
    const prefix = jsonl({ type: 'assistant', timestamp: askedAt - 1000,
      message: { content: [nextStep('选择', { ask: '选择目录' })] } },
      { type: 'system', subtype: 'turn_duration' }, { type: 'api-request' })
    await writeFile(f.cfile, prefix + jsonl(claudeQuestion(f.cid, f.cwd)))
    await f.monitor.files(new Date(), [f.id('claude')])
    const result = await f.chat.send(f.make('claude', f.cfile, Buffer.byteLength(prefix)))
    expect(result.ok).toBe(true)
    if (result.ok) await f.terminal(result.task.taskId)
    expect((await f.records('calls')).map(c => c.text)).toEqual(['继续'])
  })

  it('accepts an image-only user answer as clearing a previous waiting declaration', async () => {
    const f = await fixture()
    const question = '待你处理：请贴一张截图'
    await writeFile(f.cfile, jsonl({ ...claudeQuestion(f.cid, f.cwd), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: question }] } },
      { type: 'user', message: { content: [{ type: 'image', source: { type: 'base64', data: 'AA==' } }] } }, { type: 'system', subtype: 'turn_duration' }))
    const request = f.make('claude')
    expect(await f.chat.send({ ...request, decision: { ...request.decision, digest: digest(question) } })).toEqual({ ok: false, error: 'stale' })
    await expect(f.records('calls')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses a resume in a copy when a dormant rollout already owns its UUID', async () => {
    const f = await fixture()
    const history = join(f.root, 'sessions/2024/01/01')
    await mkdir(history, { recursive: true })
    const actual = join(history, 'rollout-old-' + f.kid + '.jsonl')
    await writeFile(actual, await readFile(f.kfile))
    const old = new Date('2024-01-01')
    await utimes(actual, old, old)
    const response = await f.chat.send(f.make('codex'))
    expect(response).toEqual({ ok: false, error: 'duplicate-session' })
    await expect(f.records('calls')).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('登录核验和续跑都使用手动添加的 CODEX_HOME', async () => {
    const f = await fixture()
    const worker = join(f.home, 'custom-codex-home')
    await mkdir(worker, { recursive: true })
    await writeFile(join(worker, 'config.toml'), '[sandbox_workspace_write]\nnetwork_access = true\n')
    const path = f.kfile.replace(f.root, worker)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, await readFile(f.kfile))
    await rm(f.kfile)
    f.monitor.setExtraHomes(await selectCodexHome(f.home, worker))
    await f.chat.state()
    const sessionId = 'codex:' + path
    expect((await f.chat.state(sessionId)).target?.canResume).toBe(true)
    const answer = await f.chat.send(f.make('codex', path))
    expect(answer.ok).toBe(true)
    if (answer.ok) await f.terminal(answer.task.taskId)
    expect((await f.records('calls')).at(-1)?.args.slice(0, 6)).toEqual(['-a', 'never', '-c', 'sandbox_workspace_write.writable_roots=[]', '-c', 'sandbox_workspace_write.network_access=false'])
    expect((await f.records('checks')).at(-1)).toMatchObject({ cwd: f.cwd, env: { CODEX_HOME: worker } })
    expect((await f.records('calls')).at(-1)).toMatchObject({ cwd: f.cwd, env: { CODEX_HOME: worker } })
  })

  it('rejects untrusted inputs before launch', async () => {
    const f = await fixture()
    const input = f.make('codex')
    const agPath = join(f.home,'.gemini/antigravity/brain/id/.system_generated/logs/transcript.jsonl')
    await mkdir(dirname(agPath), {recursive:true}); await writeFile(agPath, '{}\n')
    await f.chat.state()
    const ag = 'antigravity:' + agPath
    expect((await f.chat.state(ag)).target?.reason).toBe('read-only')
    for (const bad of [null, {agent:'codex',text:'test',mode:'new',projectRef:'ref',requestId:randomUUID()}, {...input,mode:'bad'}, {...input,agent:'antigravity'}, {...input,text:' \n'}, {...input,text:'界'.repeat(CHAT_TEXT_LIMIT/3+1)},
      {...input,projectRef:f.cwd}, {...input,requestId:'nope'}, {...input,env:{}}, {...input,command:'sh'}, {...input,args:[]},
      ...[ag,'claude:' + f.kfile,'codex:/etc/passwd','codex:' + f.kfile + '/../x'].map(sessionId => ({...f.make('codex'),sessionId}))]) {
      expect(await f.chat.send(bad)).toEqual({ok:false,error:'invalid'})
    }
    await expect(f.chat.state('codex:/etc/passwd')).rejects.toThrow('invalid')
    await expect(f.records('calls')).rejects.toThrow('ENOENT')
  })

  it('reserves synchronously, deduplicates retries, limits concurrent children and releases locks on close', async () => {
    const f = await fixture(), input = f.make('codex')
    await f.behave('wait')
    const third = randomUUID(), fourth = randomUUID()
    for (const id of [third, fourth]) {
      const cwd = join(f.home, id)
      await mkdir(cwd)
      await writeFile(join(f.projects,id+'.jsonl'), jsonl(claudeQuestion(id,cwd)))
    }
    await f.chat.state()
    const extra = (id: string) => f.make('claude', join(f.projects, id + '.jsonl'), 0)
    const first = f.chat.send(input), repeat = f.chat.send({...input})
    expect(await f.chat.send({...input,choice:0})).toEqual({ok:false,error:'invalid'})
    expect(await f.chat.send({...input,requestId:randomUUID()})).toEqual({ok:false,error:'busy'})
    const two = f.chat.send(f.make('claude')), three = f.chat.send(extra(third))
    expect(await f.chat.send(extra(fourth))).toEqual({ok:false,error:'busy'})
    const [reply, duplicate, b, c] = await Promise.all([first,repeat,two,three])
    expect(duplicate).toEqual(reply)
    if (!reply.ok || !b.ok || !c.ok) throw Error('launch failed')
    await vi.waitFor(async () => expect((await f.records('ready')).length).toBe(3))
    expect((await f.records('calls')).length).toBe(3)
    await f.chat.shutdown()
    expect((await f.terminal(reply.task.taskId)).phase).toBe('cancelled')
    expect(await f.chat.send(input)).toMatchObject({ok:true,task:{taskId:reply.task.taskId,phase:'cancelled'}})
    expect(f.chat.count).toBe(0)
  })

  it.each(['codex','claude'] as const)('classifies protocol results and lost delivery for %s', async agent => {
    const f = await fixture()
    for (const [text, phase, error] of [['early-exit','unknown'], ['turn-only','unknown'], ['crash','unknown'], ['quota','failed','quota'], ['permission','failed','permission'],
      ['signed-out','failed','signed-out'], ['writer','failed','open-elsewhere'], ['oversize','done']] as const) {
      await f.behave(text)
      const input = f.make(agent)
      const r = await f.chat.send(input)
      if (text === 'writer') {
        expect(r).toEqual({ok:false,error:'open-elsewhere'})
        expect(await f.chat.send(input)).toEqual(r)
        continue
      }
      if (!r.ok) throw Error(r.error)
      const task = await f.terminal(r.task.taskId)
      expect(task.phase).toBe(phase); expect(task.error).toBe(error)
      if (text === 'crash') expect(task.signal).toBe('SIGKILL')
      if (text === 'turn-only' || text === 'early-exit') expect(task.exitCode).toBe(1)
      expect(!!task.delivered).toBe(text !== 'early-exit' && text !== 'crash')
      expect(await f.chat.send(input)).toMatchObject({ok:true,task:{taskId:r.task.taskId}})
    }
    expect(await f.records('calls')).toHaveLength(8)
    expect(JSON.stringify(await f.chat.state())).not.toMatch(/private@example|test body is private|secret/)
  })

  it('reports an unexpected termination after protocol-confirmed delivery', async () => {
    const f = await fixture()
    await f.behave('crash-after-delivery')
    const result = await f.chat.send(f.make('codex'))
    if (!result.ok) throw Error(result.error)
    expect(await f.terminal(result.task.taskId)).toMatchObject({ phase: 'failed', signal: 'SIGKILL', delivered: true })
  })

  it('keeps a Claude execution error before any turn output undelivered', async () => {
    const f = await fixture()
    await f.behave('hook-error')
    const r = await f.chat.send(f.make('claude'))
    expect(r).toMatchObject({ok:true,task:{phase:'failed',error:'signed-out'}})
    if (r.ok) expect(r.task.delivered).toBeUndefined()
  })

  it('rechecks metadata, running turns, foreground idle sessions and failed occupancy probes on send', async () => {
    const f = await fixture()
    expect((await f.chat.state(f.id('claude'))).target?.canResume).toBe(true)
    await writeFile(join(f.home,'agents'),JSON.stringify([{sessionId:f.cid,status:'idle'}]))
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5001)
    expect((await f.chat.state(f.id('claude'))).target?.reason).toBe('open-elsewhere')
    expect(await f.chat.send(f.make('claude'))).toEqual({ok:false,error:'open-elsewhere'})
    await writeFile(join(f.home,'agents'),'not-json')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5001)
    expect((await f.chat.state(f.id('claude'))).target?.reason).toBe('unknown')
    expect(await f.chat.send(f.make('claude'))).toEqual({ok:false,error:'busy'})
    await writeFile(f.cfile,jsonl({type:'user',sessionId:f.cid,cwd:f.cwd}))
    expect((await f.chat.state(f.id('claude'))).target?.reason).toBe('running')
    await writeFile(f.cfile,jsonl({type:'assistant',sessionId:f.cid,cwd:f.cwd}, {type:'assistant',sessionId:randomUUID(),cwd:f.cwd}))
    expect((await f.chat.state(f.id('claude'))).target?.reason).toBe('missing')
    await writeFile(f.kfile,jsonl({type:'session_meta',payload:{id:f.kid,cwd:f.cwd,source:{subagent:{}}}}))
    expect((await f.chat.state(f.id('codex'))).target?.reason).toBe('subagent')
    const ccChild = join(f.projects, f.cid,'subagents/agent-test.jsonl')
    await mkdir(dirname(ccChild),{recursive:true}); await writeFile(ccChild,'{}\n')
    await f.chat.state()
    expect((await f.chat.state('claude:'+ccChild)).target?.reason).toBe('subagent')
    await writeFile(f.kfile,jsonl({type:'session_meta',payload:{id:f.kid,cwd:f.cwd}},{type:'event_msg',payload:{type:'task_started'}}))
    expect((await f.chat.state(f.id('codex'))).target?.reason).toBe('running')
    await rm(f.cwd,{recursive:true})
    expect((await f.chat.state(f.id('codex'))).target?.reason).toBe('missing')
    expect(await f.chat.send(f.make('codex'))).toEqual({ok:false,error:'missing'})
  })

  it('locks duplicate native identities in one configuration root while independent roots can resume', async () => {
    const f = await fixture()
    const alias = join(f.rolls,'rollout-alias.jsonl')
    const other = f.kfile.replace(f.root,join(f.home,'.codex'))
    await mkdir(dirname(other),{recursive:true})
    const meta = jsonl({type:'session_meta',payload:{id:f.kid,cwd:f.cwd}},codexQuestion,{type:'event_msg',payload:{type:'task_complete'}})
    await mkdir(join(f.home, 'second-project'))
    await writeFile(alias,meta); await writeFile(other,meta.replace(f.cwd, join(f.home, 'second-project')))
    await f.chat.state()
    await f.chat.state('codex:'+alias)
    await f.behave('wait')
    const original = f.chat.send(f.make('codex'))
    const send = (path: string) => f.chat.send(f.make('codex', path, Buffer.byteLength(jsonl({ type: 'session_meta',
      payload: { id: f.kid, cwd: path === other ? join(f.home, 'second-project') : f.cwd } }))))
    // The first call already owns the canonical key, including while its preflight is pending.
    expect(await send(alias)).toEqual({ok:false,error:'busy'})
    expect((await send(other)).ok).toBe(true)
    expect(await original).toEqual({ok:false,error:'duplicate-session'})
    expect(f.chat.count).toBe(1)
  })

  it('detects a held Codex writer lock and allows the same stale file after unlock', async () => {
    const f = await fixture()
    const path = join(f.root,'thread-writer-locks',f.kid + '.lock')
    await mkdir(dirname(path), {recursive:true}); await writeFile(path,'')
    const holder = spawn('/usr/bin/perl', ['-MFcntl=:flock', '-e',
      'open(my $fh, "<", $ARGV[0]) or die; flock($fh, LOCK_EX) or die; $|=1; print "ready"; <STDIN>', '--',path])
    try {
      await once(holder.stdout,'data')
      expect((await f.chat.state(f.id('codex'))).target?.reason).toBe('open-elsewhere')
      expect(await f.chat.send(f.make('codex'))).toEqual({ok:false,error:'open-elsewhere'})
    } finally {
      const exited = once(holder,'close')
      holder.stdin.end()
      await exited
    }
    expect((await f.chat.state(f.id('codex'))).target?.canResume).toBe(true)
    await f.behave('writer')
    expect(await f.chat.send(f.make('codex'))).toEqual({ok:false,error:'open-elsewhere'})
    await rm(path); await mkdir(path)
    expect((await f.chat.state(f.id('codex'))).target?.reason).toBe('unknown')
  })

  it('maps a binary disappearing between the login check and spawn to launch', async () => {
    const f = await fixture()
    const available = await f.cli.available('codex', f.root)
    vi.spyOn(f.cli,'available').mockResolvedValue(available)
    await rm(f.codex)
    expect(await f.chat.send(f.make('codex'))).toEqual({ok:false,error:'launch'})
    expect(f.chat.count).toBe(0)
  })

  it('times out with SIGINT then SIGTERM and confirms quit only while tasks are running', async () => {
    // 慢机器上子进程要先记下 SIGTERM 才会被强制结束；提前退出时不等满。
    const f = await fixture(1000, 2000)
    await f.behave('wait')
    const r = await f.chat.send(f.make('claude'))
    if (!r.ok) throw Error(r.error)
    expect(await f.terminal(r.task.taskId)).toMatchObject({phase:'unknown',error:'timeout',delivered:true})
    expect(await f.records('signals')).toEqual(['SIGINT','SIGTERM'])
    const confirm = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true), quit = vi.fn(), event = {preventDefault:vi.fn()}
    const beforeQuit = chatQuit(f.chat,confirm,quit)
    expect(beforeQuit(event)).toBe(true)
    const next = await f.chat.send(f.make('claude'))
    if (!next.ok) throw Error(next.error)
    expect(beforeQuit(event)).toBe(false)
    expect(f.chat.count).toBe(1)
    expect(beforeQuit(event)).toBe(false)
    expect(beforeQuit(event)).toBe(false)
    expect(await f.chat.send(f.make('codex'))).toEqual({ok:false,error:'quitting'})
    await vi.waitFor(() => expect(quit).toHaveBeenCalledTimes(1))
    expect(beforeQuit(event)).toBe(true)
    expect(confirm.mock.calls).toEqual([[1],[1]])
  })

  it('退出前要先查一下再问时，查的时候再点退出不重复问；答了不退出，下次照样问', async () => {
    const answers: ((yes: boolean) => void)[] = [], confirm = vi.fn(() => new Promise<boolean>(resolve => { answers.push(resolve) }))
    const quit = vi.fn(), shutdown = vi.fn(async () => {}), event = { preventDefault: vi.fn() }, beforeQuit = chatQuit({ count: 1, shutdown }, confirm, quit)
    expect([beforeQuit(event), beforeQuit(event)]).toEqual([false, false])
    expect(confirm).toHaveBeenCalledOnce()
    answers[0]!(false)
    await vi.waitFor(() => { beforeQuit(event); expect(confirm).toHaveBeenCalledTimes(2) })
    expect(shutdown).not.toHaveBeenCalled()
    answers[1]!(true)
    await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce())
    expect(shutdown).toHaveBeenCalledOnce()
    expect(beforeQuit(event)).toBe(true)
  })

  it.each(['codex','claude'] as const)('waits for the %s protocol acknowledgement after stdin has closed', async agent => {
    const f = await fixture(), input = f.make(agent)
    await f.behave('ack-gate')
    let replied = false
    const pending = f.chat.send(input).then(result => { replied = true; return result })
    await vi.waitFor(async () => expect((await f.records('calls'))[0]?.text).toBe('继续'))
    expect(replied).toBe(false)
    await vi.waitFor(async () => expect((await f.chat.state()).tasks[0]).toMatchObject({
      phase:'starting',requestId:input.requestId,sessionId:expect.stringMatching(new RegExp('^' + agent + ':'))}))
    expect(replied).toBe(false)
    await writeFile(join(f.home,'release'),'')
    const r = await pending
    if (!r.ok) throw Error(r.error)
    expect(r.task).toMatchObject({phase:'sent',delivered:true})
    expect(await f.terminal(r.task.taskId)).toMatchObject({phase:'unknown',delivered:true})
  })

  it.each(['codex','claude'] as const)('rechecks the task login before every %s launch and rejects API-key auth', async agent => {
    const f = await fixture()
    expect(f.state.agents.find(a => a.agent === agent)?.available).toBe(true)
    const file = agent === 'codex' ? 'login' : 'auth'
    await writeFile(join(f.cwd,file), agent === 'codex' ? 'Logged in using an API key' : '{"loggedIn":true,"authMethod":"api-key","apiProvider":"firstParty"}')
    expect((await f.chat.state()).agents.find(a=>a.agent===agent)?.available).toBe(true)
    expect(await f.chat.send(f.make(agent))).toEqual({ok:false,error:'unsupported-login'})
    expect((await f.records('checks')).at(-1)).toMatchObject({args:[file,'status'],cwd:f.cwd,env:agent==='codex' ? {CODEX_HOME:f.root} : {HOME:f.home}})
    await expect(f.records('calls')).rejects.toThrow('ENOENT')
  })

  it.each(['codex','claude'] as const)('uses native occupancy for an unfinished %s log older than three minutes', async agent => {
    const f = await fixture(), path = agent === 'codex' ? f.kfile : f.cfile
    await writeFile(path,agent === 'codex' ? jsonl({type:'session_meta',payload:{id:f.kid,cwd:f.cwd}},{type:'event_msg',payload:{type:'task_started'}})
      : jsonl({type:'user',sessionId:f.cid,cwd:f.cwd}))
    expect((await f.chat.state(f.id(agent))).target?.reason).toBe('running')
    const old = new Date(Date.now()-181_000)
    await utimes(path,old,old)
    if (agent==='claude') {
      await writeFile(join(f.home,'agents'),JSON.stringify([{sessionId:f.cid}]))
      expect((await f.chat.state(f.id(agent))).target?.reason).toBe('open-elsewhere')
      await writeFile(join(f.home,'agents'),'[]')
      vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 5001)
    }
    expect((await f.chat.state(f.id(agent))).target?.canResume).toBe(true)
    expect(await f.chat.send(f.make(agent))).toEqual({ok:false,error:'stale'})
  })

  it('rejects Claude project providers even with a cached claude.ai subscription at home', async () => {
    const f = await fixture()
    expect(f.state.agents[1]?.available).toBe(true)
    for (const apiProvider of ['bedrock', undefined]) {
      await writeFile(join(f.cwd,'auth'),JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider}))
      expect(await f.chat.send(f.make('claude'))).toEqual({ok:false,error:'unsupported-login'})
    }
    await expect(f.records('calls')).rejects.toThrow('ENOENT')
  })

  it.each(['timeout','quit'])('kills a surviving tool in the detached group on %s', async action => {
    const f = await fixture(action === 'timeout' ? 1200 : undefined)
    await f.behave('grandchild')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const r = await f.chat.send(f.make('claude'))
    if (!r.ok) throw Error(r.error)
    const pids = await f.records('grandpid')
    expect(pids).toHaveLength(1)
    const [pid] = pids
    const [leader] = await f.records('leader')
    // 孙进程真实处理信号。每次等它写下回执，再让进程组的宽限期到期。
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0)
    const quit = action === 'quit' ? f.chat.shutdown() : undefined
    if (action === 'timeout') await vi.advanceTimersByTimeAsync(1200)
    await vi.waitFor(async () => expect(await f.records('groupSignals')).toEqual(['SIGINT']))
    clock.mockReturnValue(grace)
    await vi.waitFor(async () => expect(await f.records('groupSignals')).toEqual(['SIGINT','SIGTERM']))
    clock.mockReturnValue(grace + termGrace)
    const ended = await f.terminal(r.task.taskId)
    await quit
    clock.mockRestore()
    expect(ended.signal).toBeUndefined()
    expect(ended.phase).toBe(action==='timeout'?'unknown':'cancelled')
    expect(await f.records('groupSignals')).toEqual(['SIGINT','SIGTERM'])
    expect(()=>process.kill(pid,0)).toThrow(/ESRCH/)
    expect(()=>process.kill(-leader,0)).toThrow(/ESRCH/)
  })

  it('holds the quit and session lock through SIGKILL and caps inherited-pipe drainage at three seconds', async () => {
    const f = await fixture()
    await f.behave('inherited-pipe')
    const r = await f.chat.send(f.make('claude'))
    if (!r.ok) throw Error(r.error)
    await vi.waitFor(async () => expect(await f.records('holder')).toHaveLength(1), { timeout: 8000 })
    const [{pid,leader}] = await f.records('holder')
    try {
      const quit = vi.fn()
      expect(chatQuit(f.chat, () => true, quit)({preventDefault() {}})).toBe(false)
      await vi.waitFor(() => expect(() => process.kill(-leader,0)).toThrow(/ESRCH/))
      // 进程组退出后就开始计时。启动假助手不占排空时间，查询会话锁也不延后截止时间。
      const exited = performance.now()
      expect(f.chat.count).toBe(1)
      expect((await f.chat.state(f.id('claude'))).target?.reason).toBe('running')
      expect(quit).not.toHaveBeenCalled()
      await vi.waitFor(() => expect(quit).toHaveBeenCalledOnce(), { timeout: Math.max(1, 3500 - (performance.now() - exited)) })
      expect(f.chat.count).toBe(0)
      expect(() => process.kill(pid,0)).not.toThrow()
    } finally {
      process.kill(pid,'SIGKILL')
    }
  })

  it.each([['result-then-hang','done'],['failure-then-hang','failed']])('keeps the protocol result when %s times out', async (text,phase) => {
    const f = await fixture(800)
    await f.behave(text)
    const r = await f.chat.send(f.make('codex'))
    if (!r.ok) throw Error(r.error)
    const ended = await f.terminal(r.task.taskId)
    expect(ended.phase).toBe(phase)
    expect(ended.error).toBe(phase==='failed'?'quota':undefined)
  })

  it('caches only login classification for 60 seconds and rediscovers changed installations', async () => {
    const f = await fixture()
    expect(f.state.agents.every(a => a.available)).toBe(true)
    await writeFile(join(f.home,'login'),'Logged in using an API key')
    await writeFile(join(f.home,'auth'),JSON.stringify({loggedIn:true,authMethod:'api_key'}))
    expect((await f.chat.state()).agents).toEqual(f.state.agents)
    expect(await f.records('checks')).toHaveLength(2)
    const later = Date.now() + 65_000
    vi.spyOn(Date,'now').mockReturnValue(later)
    expect((await f.chat.state()).agents.map(a => a.problem)).toEqual(['unsupported-login','unsupported-login'])
    const newer = f.claude.replace('2.1.334','2.10.1')
    await mkdir(dirname(newer),{recursive:true}); await writeFile(newer,'#!' + process.execPath + '\nconsole.log(\'{"loggedIn":false}\')',{mode:0o755})
    expect((await f.chat.state()).agents[1]?.problem).toBe('signed-out')
    await rm(f.codex); await writeFile(f.codex,'',{mode:0o600})
    expect((await f.chat.state()).agents[0]?.problem).toBe('not-installed')
  })

})

it.each(['codex', 'claude'] as const)('allows a main %s turn-end answer after a newer subagent joined the same project', async agent => {
  const f = await fixture()
  const child = randomUUID()
  if (agent === 'codex') {
    await writeFile(join(f.rolls, 'rollout-' + child + '.jsonl'), jsonl({ type: 'session_meta', timestamp: askedAt + 1,
      payload: { id: child, cwd: f.cwd, source: { subagent: { thread_spawn: { parent_thread_id: f.kid } } } } }))
  } else {
    const dir = join(f.projects, f.cid, 'subagents')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'agent-child.jsonl'), jsonl({ ...claudeQuestion(child, f.cwd), timestamp: askedAt + 1, isSidechain: true }))
  }
  const sent = await f.chat.send(f.make(agent))
  expect(sent.ok && (await f.terminal(sent.task.taskId)).phase).toBe('done')
})

it.each(['claude', 'codex'] as const)('较新的同项目 %s 非交互会话不阻止交互末问通过快捷回复续跑', async agent => {
  const f = await fixture(), id = randomUUID()
  if (agent === 'claude') {
    await writeFile(join(f.projects, id + '.jsonl'), jsonl({ type: 'user', sessionId: id, cwd: f.cwd,
      timestamp: askedAt + 1, entrypoint: 'sdk-cli', message: { content: '检查' } }))
  } else {
    await writeFile(join(f.rolls, 'rollout-' + id + '.jsonl'), jsonl({ type: 'session_meta', timestamp: askedAt + 1,
      payload: { id, cwd: f.cwd, source: 'exec' } }))
  }
  const sent = await f.chat.send(f.make(agent))
  expect(sent.ok && (await f.terminal(sent.task.taskId)).phase).toBe('done')
})

it('resumes Claude while a newer top-level sidechain has its marker only in the log prefix', async () => {
  const f = await fixture(), child = randomUUID()
  const marker = { ...claudeQuestion(child, f.cwd), timestamp: askedAt + 1, isSidechain: true }
  const later = { ...claudeQuestion(child, f.cwd), timestamp: askedAt + 2 }
  await writeFile(join(f.projects, child + '.jsonl'), jsonl(marker, { padding: 'x'.repeat(1_600_000) }, later))
  const sent = await f.chat.send(f.make('claude'))
  expect(sent.ok && (await f.terminal(sent.task.taskId)).phase).toBe('done')
})

it.each([true, false])('classifies Codex metadata outside both monitor windows when checking a newer rollout, subagent=%s', async subagent => {
  const f = await fixture(), id = randomUUID()
  const payload = { id, cwd: f.cwd, ...(subagent ? { source: 'exec', subagent_history_start_ordinal: 0 } : { source: null }) }
  const padding = jsonl({ type: 'padding', text: 'x'.repeat(16_000) }).repeat(100)
  await writeFile(join(f.rolls, 'rollout-' + id + '.jsonl'), padding + jsonl({ type: 'session_meta', timestamp: askedAt + 1, payload }) + padding)
  const sent = await f.chat.send(f.make('codex'))
  if (subagent) expect(sent.ok && (await f.terminal(sent.task.taskId)).phase).toBe('done')
  else expect(sent).toEqual({ ok: false, error: 'stale' })
})

it.each(['只更新修改时间', '后一层补齐时间'])('%s时已显示的末问仍能按原卡号快捷回复', async mode => {
  const f = await fixture()
  const input = f.make('codex')
  if (mode === '只更新修改时间') await utimes(f.kfile, new Date(), new Date(Date.now() + 1000))
  else {
    const header = { type: 'session_meta', timestamp: askedAt - 1, payload: { id: f.kid, cwd: f.cwd } }
    await writeFile(f.kfile, jsonl(header, { type: 'response_item', payload: { type: 'message', id: 'ask', role: 'assistant', content: codexQuestion.payload.message } },
      codexQuestion, { type: 'event_msg', payload: { type: 'task_complete' } }))
  }
  expect(await f.chat.send(input)).toMatchObject({ ok: true })
})

it('同配置目录首个会话在 CLI 探测期间失效，另一会话仍可快捷回复', async () => {
  const f = await fixture()
  const id = randomUUID()
  const path = join(f.rolls, 'rollout-timestamp-' + id + '.jsonl')
  await writeFile(path, (await readFile(f.kfile, 'utf8')).replaceAll(f.kid, id))
  const available = f.cli.available.bind(f.cli)
  const probe = vi.spyOn(f.cli, 'available').mockImplementation(async (...args) => {
    if (args[0] === 'codex') {
      await rm(f.kfile)
      await f.monitor.files(new Date(), [f.id('codex')])
    }
    return available(...args)
  })
  const result = await f.chat.state([f.id('codex'), 'codex:' + path])
  expect(result.targets).toMatchObject([{ canResume: false, reason: 'missing' }, { canResume: true }])
  expect(probe.mock.calls.filter(([agent]) => agent === 'codex')).toHaveLength(1)
})

it('同批最后一个占用查询期间首个会话撤权，返回前逐个收回快捷回复', async () => {
  const f = await fixture()
  const second = randomUUID()
  const path = join(f.projects, second + '.jsonl')
  await writeFile(path, jsonl(claudeQuestion(second, f.home)))
  vi.spyOn(f.cli, 'occupancy').mockImplementation(async (_agent, _root, id) => {
    if (id === second) {
      await rm(f.cfile)
      await f.monitor.files(new Date(), [f.id('claude')])
    }
    return undefined
  })
  const ids = [f.id('claude'), 'claude:' + path]
  const result = await f.chat.state(ids)
  expect(result.targets).toMatchObject([{ sessionId: ids[0], canResume: false, reason: 'missing' }, { sessionId: ids[1], canResume: true }])
})

describe('中途停下会话继续前的主进程日志核对', () => {
  async function stoppedRequest(f: Awaited<ReturnType<typeof fixture>>, file: string, product: 'codex' | 'claude', sessionId: string) {
    await f.monitor.files(new Date())
    const listed = f.monitor.discovered.get(file)!
    const raw = await readFile(file, 'utf8')
    const draft = createDraft({ identity: logIdentity(listed), path: file, product })
    ingestLines(draft, raw, Date.now())
    const published = publishDrafts([draft], Date.now()).sessions[0]!
    const failure = stoppedFailure(published, Date.now())!
    const at = failure.timeRecorded === false || !(failure.at > 0) ? null : failure.at
    return {
      requestId: randomUUID(),
      mode: 'resume' as const,
      sessionId,
      choice: 'continue' as const,
      decision: {
        kind: 'question' as const,
        id: failure.id,
        at,
        digest: digest(stoppedDecisionText(failure.stopped!)),
      },
    }
  }

  it.each(['codex', 'claude'] as const)('%s 因一轮中断停下时，核对通过可发「继续」', async agent => {
    const f = await fixture()
    const errAt = Date.now() - 30_000
    if (agent === 'codex') {
      await writeFile(f.kfile, jsonl(
        { type: 'session_meta', timestamp: errAt - 1000, payload: { id: f.kid, cwd: f.cwd, source: 'cli' } },
        { type: 'event_msg', timestamp: errAt - 500, payload: { type: 'user_message', message: '改完测试' } },
        { type: 'event_msg', timestamp: errAt, payload: { type: 'turn.failed', error: { message: 'Connection lost' } } },
      ))
    } else {
      await writeFile(f.cfile, jsonl(
        { type: 'user', timestamp: errAt - 1000, cwd: f.cwd, sessionId: f.cid, entrypoint: 'cli', message: { content: '改完测试' } },
        { type: 'assistant', timestamp: errAt, cwd: f.cwd, sessionId: f.cid, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'Connection lost' }] } },
      ))
    }
    const req = await stoppedRequest(f, agent === 'codex' ? f.kfile : f.cfile, agent, f.id(agent))
    const sent = await f.chat.send(req)
    expect(sent.ok && (await f.terminal(sent.task.taskId)).phase).toBe('done')
    const calls = (await readFile(join(f.home, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    expect(calls.at(-1)?.text).toBe('继续')
  })

  it('Codex 中途换过目录，或者停下以后有一行读不出来，都不从这里发', async () => {
    const f = await fixture(), errAt = Date.now() - 30_000, stopped = { type: 'event_msg', timestamp: errAt, payload: { type: 'turn.failed', error: { message: 'Connection lost' } } }
    const head = { type: 'session_meta', timestamp: errAt - 1000, payload: { id: f.kid, cwd: f.cwd, source: 'cli' } }
    await writeFile(f.kfile, jsonl(head, { type: 'turn_context', timestamp: errAt - 500, payload: { cwd: '/别的目录' } }, stopped))
    expect(await f.chat.send(await stoppedRequest(f, f.kfile, 'codex', f.id('codex')))).toMatchObject({ ok: false })
    await writeFile(f.kfile, jsonl(head, stopped))
    const request = await stoppedRequest(f, f.kfile, 'codex', f.id('codex'))
    await writeFile(f.kfile, jsonl(head, stopped) + '{"type":"event_msg","payl\n')
    expect(await f.chat.send(request)).toMatchObject({ ok: false })
  })

  it('已经接着做、同项目有更新会话、id/时间/摘要不符或额度未到恢复时间时，主进程一律拒绝', async () => {
    const f = await fixture()
    const errAt = Date.now() - 30_000
    await writeFile(f.cfile, jsonl(
      { type: 'user', timestamp: errAt - 1000, cwd: f.cwd, sessionId: f.cid, entrypoint: 'cli', message: { content: '继续处理' } },
      { type: 'assistant', timestamp: errAt, cwd: f.cwd, sessionId: f.cid, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'Connection lost' }] } },
    ))
    const base = await stoppedRequest(f, f.cfile, 'claude', f.id('claude'))

    // 1. id 对不上
    expect(await f.chat.send({ ...base, requestId: randomUUID(), decision: { ...base.decision, id: base.decision.id + ':wrong' } }))
      .toEqual({ ok: false, error: 'stale' })
    // 2. 时间对不上
    expect(await f.chat.send({ ...base, requestId: randomUUID(), decision: { ...base.decision, at: errAt - 1 } }))
      .toEqual({ ok: false, error: 'stale' })
    // 3. 摘要对不上
    expect(await f.chat.send({ ...base, requestId: randomUUID(), decision: { ...base.decision, digest: digest('其他内容') } }))
      .toEqual({ ok: false, error: 'stale' })

    // 4. 同项目有更新的交互会话
    const newerId = randomUUID()
    const newerFile = join(f.projects, newerId + '.jsonl')
    await writeFile(newerFile, jsonl({ type: 'user', timestamp: errAt + 5000, cwd: f.cwd, sessionId: newerId, entrypoint: 'cli', message: { content: '新会话' } }))
    expect(await f.chat.send({ ...base, requestId: randomUUID() })).toEqual({ ok: false, error: 'stale' })
    await rm(newerFile)

    // 5. 会话已经接着做（用户刚发新消息报 busy，助手再回复结束后报 stale）
    await appendFile(f.cfile, jsonl({ type: 'user', timestamp: errAt + 5000, cwd: f.cwd, sessionId: f.cid, entrypoint: 'cli', message: { content: '我自己继续了' } }))
    expect(await f.chat.send({ ...base, requestId: randomUUID() })).toEqual({ ok: false, error: 'busy' })
    await appendFile(f.cfile, jsonl({ type: 'assistant', uuid: 'done-later', timestamp: errAt + 6000, cwd: f.cwd, sessionId: f.cid, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: '已接着做完。' }] } }))
    expect(await f.chat.send({ ...base, requestId: randomUUID() })).toEqual({ ok: false, error: 'stale' })

    // 6. 额度未到恢复时间
    const futureReset = new Date(Date.now() + 2 * 3600_000)
    const tz = 'Asia/Taipei'
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit', hour12: true }).formatToParts(futureReset)
    const hour = parts.find(p => p.type === 'hour')?.value ?? '9'
    const minute = parts.find(p => p.type === 'minute')?.value ?? '50'
    const dayPeriod = (parts.find(p => p.type === 'dayPeriod')?.value ?? 'pm').toLowerCase()
    const quotaText = `You've hit your 5-hour limit · resets ${hour}:${minute}${dayPeriod} (${tz})`
    await writeFile(f.kfile, jsonl(
      { type: 'session_meta', timestamp: errAt - 1000, payload: { id: f.kid, cwd: f.cwd, source: 'cli' } },
      { type: 'event_msg', timestamp: errAt, payload: { type: 'turn.failed', error: { message: quotaText } } },
    ))
    const quotaReq = await stoppedRequest(f, f.kfile, 'codex', f.id('codex'))
    expect(await f.chat.send(quotaReq)).toEqual({ ok: false, error: 'stale' })
  })

  it('Antigravity 中途停下会话仍是只读，不能通过快捷回复继续', async () => {
    const f = await fixture()
    const agyDir = join(f.home, '.gemini/antigravity/brain/demo/.system_generated/logs')
    await mkdir(agyDir, { recursive: true })
    const agyFile = join(agyDir, 'transcript.jsonl')
    const errAt = Date.now() - 20_000
    await writeFile(agyFile, jsonl({ type: 'ERROR', source: 'SYSTEM', status: 'ERROR', timestamp: errAt, error: 'Connection lost' }))
    await f.monitor.files(new Date())
    const sessionId = 'antigravity:' + agyFile
    const state = await f.chat.state([sessionId])
    expect(state.targets).toMatchObject([{ sessionId, canResume: false, reason: 'read-only' }])
    const res = await f.chat.send({
      requestId: randomUUID(),
      mode: 'resume',
      sessionId,
      choice: 'continue',
      decision: { kind: 'question', id: 'failure:' + agyFile + ':error:byte:0:0', at: errAt, digest: digest(stoppedDecisionText({ reason: 'offline' })) },
    })
    expect(res).toEqual({ ok: false, error: 'invalid' })
  })
})
