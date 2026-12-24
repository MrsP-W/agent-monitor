import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, vi } from 'vitest'
import { command } from '../command.ts'
import type { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import type { Dispatch } from '../../src/main/dispatch.ts'
import { DraftStore } from '../../src/main/draft-store.ts'
import { Groups, type GroupsOptions } from '../../src/main/groups.ts'
import { ProjectChecks } from '../../src/main/project-check.ts'
import { ProjectStore } from '../../src/main/project-store.ts'
import { defaultContextLimit, type AgentQuota, type DispatchProjectSource, type DispatchRun, type GroupMessage } from '../../src/shared/dispatch.ts'

/** 整套测试一起跑时起进程会慢，多等一会儿。 */
const until = (check: () => unknown) => vi.waitFor(check, 8000)
const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup() })

const follow = { model: 'default', effort: 'default', context: defaultContextLimit as number }
const chosen = { lead: follow, ui: { model: 'fable', effort: 'default' } }
afterEach(() => { chosen.lead = follow })

/** 假的 Claude 命令行：按收到的话回一段事先写好的事件。 */
const cli = `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ args, rolesFile: process.env.AGENT_ROLES_FILE, cwd: process.cwd(), pid: process.pid, limit: process.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW }) + '\\n')
const out = row => process.stdout.write(JSON.stringify(row) + '\\n')
const logRow = row => fs.appendFileSync(project + '/' + session + '.jsonl', JSON.stringify(row) + '\\n')
const say = text => {
  const usage = { input_tokens: fs.existsSync('到线') ? 8000 : 1000, cache_read_input_tokens: 70000, cache_creation_input_tokens: 2000 }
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
// 和真的一样：没说过话的对话接不回来，已经有文件的编号不能拿来新开。
const past = fs.existsSync(project + '/' + session + '.jsonl') ? fs.readFileSync(project + '/' + session + '.jsonl', 'utf8') : ''
if (args.at(-2) === '--resume' ? !/"type":"(?:user|assistant)"/.test(past) : past) {
  process.stderr.write(past ? 'Error: Session ID ' + session + ' is already in use.' : 'No conversation found with session ID: ' + session)
  process.exit(1)
}
let buffer = ''
const receive = msg => {
  const text = msg.message.content[0].text.replace(/^（额度：[^\\n]*\\n/, '').replace(/^(?:（(?:(?:这句选的是|这句接着说|这是新的一件事)[^\\n]*|这件事的现有标准[\\s\\S]*?\\n）)\\n)+\\n/, '')
  const paused = fs.existsSync('暂停记录')
  if (!paused && text !== '/compact') {
    fs.mkdirSync(project, { recursive: true })
    fs.appendFileSync(project + '/' + session + '.jsonl', JSON.stringify({ ...msg, sessionId: session }) + '\\n')
  }
  if (paused) return
  if (text === '/compact') return compact('manual')
  if (!fs.existsSync('没读到')) out({ type: 'control_request', request_id: 'ask', request: { subtype: 'hook_callback', callback_id: 'look', input: { hook_event_name: 'UserPromptSubmit', prompt: msg.message.content[0].text } } })
  out({ type: 'system', subtype: 'init' })
  if (text.startsWith('事件：')) {
    for (const row of JSON.parse(text.slice(3))) {
      if (typeof row === 'string') say(row)
      else out(row)
    }
    return
  }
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
  // 叫它接着做原来的活，也一直干下去，不自己收尾。
  else if (text === '一直干' || text.endsWith('\\n原来的活：\\n一直干')) {}
  else if (text.startsWith('动手：')) out({ type: 'control_request', request_id: 'r', request: { subtype: 'hook_callback', callback_id: 'look', input: JSON.parse(text.slice(3)) } })
  else if (text === '制作样稿' || text === '汇总样稿') {
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{}] })
    say(text === '汇总样稿' ? '【总结】样稿正在制作' : '样稿正在制作'); done()
  }
  else if (text === '启动后台脚本') {
    require('node:child_process').spawn(process.execPath, ['-e', \`
      const fs = require('node:fs')
      fs.writeFileSync('在跑', String(process.pid))
      setInterval(() => { if (fs.existsSync('交回')) { fs.writeFileSync('报告', '做完了'); process.exit(0) } }, 20)
      setTimeout(() => process.exit(1), 8000)
    \`], { stdio: 'ignore' })
    out({ type: 'system', subtype: 'background_tasks_changed', tasks: [{}] }); done()
  }
  else if (text.startsWith('监控台刚重启')) { if (!fs.existsSync('接着干着')) done() }
  else if (text.includes('，报告：')) { say('【总结】收到交回了。'); done() }
  else { out({ type: 'assistant', parent_tool_use_id: 'sub', message: { role: 'assistant', model: 'x', content: [{ type: 'text', text: '【汇报】子代理的话' }] } }); say('答：' + text); done() }
}
process.stdin.on('data', chunk => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\\n')) >= 0) {
    const msg = JSON.parse(buffer.slice(0, i))
    buffer = buffer.slice(i + 1)
    if (msg.type === 'control_request') { fs.writeFileSync(process.env.FAKE_INPUT + '.hooks', JSON.stringify(msg.request.hooks)); if (fs.existsSync('慢答应')) continue; if (!fs.existsSync('不先问')) out({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } }); else setTimeout(() => process.exit(0), 50); continue }
    if (msg.type === 'control_response') { if (msg.response.request_id === 'ask') continue; if (msg.response.request_id !== 'r') { fs.appendFileSync('答复', JSON.stringify(msg.response) + '\\n'); continue } say('答：' + JSON.stringify(msg.response.response)); done(); continue }
    fs.appendFileSync(process.env.FAKE_INPUT, JSON.stringify(msg) + '\\n')
    if (compacting) pending.push(msg)
    else receive(msg)
  }
})
process.stdin.on('end', () => process.exit(0))
`

async function setup(projects?: DispatchProjectSource[]) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'groups-')))
  // 退出后可能还有 Git 命令在写，文件夹没空就等一下再删。
  cleanups.push(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const dir = join(home, 'shop'), bin = join(home, 'claude'), log = join(home, 'calls.jsonl'), inputLog = join(home, 'inputs.jsonl'), store = join(home, 'store')
  await mkdir(dir)
  command(bin, cli)
  const runs: DispatchRun[] = [], reports = new Map<string, string>(), disabled: string[] = [], notify = vi.fn<(key: string, name: string, message: GroupMessage) => void>(), stop = vi.fn(async (id: string) => { Object.assign(runs.find(run => run.id === id)!, { state: 'stopped', byMe: true }); return 'stopped' as const })
  const state = vi.fn(async () => ({ at: 0, runs })), onAsks = vi.fn(), changed = vi.fn<(key: string) => void>()
  const detail = vi.fn(async (id: string) => ({ run: runs.find(run => run.id === id)!, task: '', report: reports.get(id) ?? '给总指挥：改快了一半。\n\n细节' }))
  const previewImage = vi.fn((filePath: string) => `data:image/png;base64,${Buffer.from(filePath).toString('base64')}`)
  const openExternal = vi.fn(async () => {}), showItemInFolder = vi.fn()
  const openPath = vi.fn(async (_filePath: string) => '')
  const project = join(home, '.claude/projects/p')
  const available = vi.fn(async () => ({ state: { agent: 'claude' as const, available: true } as { agent: 'claude'; available: boolean; problem?: 'signed-out' | 'not-installed' }, binary: { path: bin, revision: '', directories: [] }, env: { HOME: home, PATH: process.env.PATH, CLAUDE_CODE_AUTO_COMPACT_WINDOW: '300000', FAKE_LOG: log, FAKE_INPUT: inputLog, FAKE_PROJECT: project } as NodeJS.ProcessEnv }))
  const discover = async () => (await available()).binary
  const quotas = vi.fn(async (): Promise<AgentQuota[]> => [])
  const source = projects ?? [{ key: 'cg-1', name: '网店', chats: [{ dir, hidden: false }] }]

  const projectStore = new ProjectStore(store)
  const checks = new ProjectChecks({ root: store, home, store: projectStore, environment: async () => ({ HOME: home, PATH: '/usr/bin:/bin' }) })

  const open = (now = Date.now, dispatch?: Dispatch, shutdownMs = 2_000, idleMs = 10_000, reader?: MonitorUsageReader, extra: Partial<GroupsOptions> = {}) => {
    // 默认模拟已立项的群。升级、恢复测试自己提供完整登记。
    const path = join(store, 'groups.json')
    if (!existsSync(path)) {
      const entries = source.flatMap(({ key, chats }) => {
        const locations = chats.filter(chat => !chat.hidden).map(chat => chat.dir)
        const first = locations.sort((a, b) => locations.filter(d => d === b).length - locations.filter(d => d === a).length)[0]
        return first ? [[key, { dir: key.startsWith('dir:') ? key.slice(4) : first, models: {} }]] : []
      })
      mkdirSync(store, { recursive: true })
      writeFileSync(path, JSON.stringify(Object.fromEntries(entries)))
    }
    const groups = new Groups({ now, store, home, quotas, idleMs, lostMs: 200, shutdownMs, notify, previewImage, openPath, showItemInFolder, openExternal, ...(reader && { usage: reader.group.bind(reader), effectUsage: reader.effect.bind(reader) }), disabled: () => disabled, roles: async () => chosen, configurable: async () => true, projects: { read: async () => source }, cli: { available, discover, refreshShellEnvironment: async () => ({}), environment: () => ({ HOME: home, PATH: home + ':' + process.env.PATH }), root: async () => join(home, '.claude') },
      checks, projectStore, onAsks, onChange: changed, dispatch: dispatch ?? { available: async () => true, state, runsOn: async () => [], days: async () => [], effectRuns: async () => ({ writes: [], reviews: [], excluded: [], outcomeSince: null }), stop, detail }, drafts: new DraftStore(join(home, 'data')), ...extra })
    cleanups.push(() => groups.shutdown())
    return groups
  }
  /** 「没发出去」里有哪几句。 */
  const letters = async () => (await new DraftStore(join(home, 'data')).read()).letters
  const said = async (groups: Groups, key = 'cg-1') => (await groups.chat(key))!.messages.map(message => [message.from, message.kind, message.text])
  const calls = async () => (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { args: string[]; rolesFile: string; cwd: string; pid: number; limit?: string })
  const inputs = async () => (await readFile(inputLog, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as { type: string; message: { role: string; content: ({ type: 'text'; text: string } | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } })[] } })
  const texts = async () => (await inputs()).map(row => (row.message.content[0] as { text: string }).text)
  const entry = async () => JSON.parse(await readFile(join(store, 'groups.json'), 'utf8'))['cg-1']
  const session = async () => (await entry()).session as string
  return { home, dir, store, projectStore, checks, project, quotas, source, runs, reports, state, detail, onAsks, changed, disabled, notify, stop, previewImage, openPath, openExternal, showItemInFolder, available, discover, open, letters, said, calls, inputs, texts, entry, session }
}
export { chosen, cleanups, follow, setup, until }
