// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { net } from 'electron'
import { createExplainKeys } from '../../src/main/explain-key.ts'
import type { ExplainKeySource } from '../../src/main/ipc.ts'
import { createExplainer } from '../../src/main/explain.ts'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { ExplainBridge, ExplainResult } from '../../src/renderer/workbench/Explain.tsx'
import type { ExplainSettings, MonitorSettingsBridge } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { nativePoints, sessionRequests, stuckPoints, type HubCard } from '../../src/renderer/workbench/monitor/stuck.ts'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { pollMonitor, type LogCursor } from '../../src/renderer/workbench/monitor/poll.ts'
import { MONITOR_READ_MAX } from '../../src/renderer/workbench/monitor/model.ts'
import type { MonitorConversation, MonitorMessage, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { activityExplainSnapshot, cardExplainParts } from '../../src/renderer/workbench/monitor/explain-text.ts'

vi.mock('electron', () => ({net: {fetch: vi.fn()}}))
const keys = {readSelected: async () => ({source: 'own' as const, value: 'test-key', current: () => true})}

const now = 1_800_000_000_000
beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(now) })
afterEach(() => { cleanup(); sessionStorage.clear(); localStorage.clear(); vi.restoreAllMocks() })

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name: string) => String(params?.[name]))
const message = (id: string, text: string, at: number, role: MonitorMessage['role'] = 'assistant', extra: Partial<MonitorMessage> = {}): MonitorMessage => ({ id, text, at, role, ...extra })
const session = (id: string, agent: MonitorSession['agent'], extra: Partial<MonitorSession> = {}): MonitorSession =>
  ({ id, agent, surface: 'cli', status: 'done', title: id + ' 的标题', cwd: '/projects/' + id, startedAt: now - 60_000, prompt: '', files: [], steps: [], ...extra })
const view = (id: string, ...messages: MonitorMessage[]): MonitorConversation => ({ sessionId: id, limited: false, messages })
const snapshot: MonitorSnapshot = {
  sessions: [
    session('build', 'codex'),
    session('work', 'claude', { status: 'running', lastRecordedAt: now - 20_000 }),
  ],
  running: 1, conversations: {
    build: view('build', message('q', '核对重试设置', now - 150_000, 'user'), message('a', '重试 3 次还是 5 次？', now - 60_000, 'assistant', {sourceCwd: '/projects/build'})),
    work: view('work', message('q', '整理发布说明', now - 50_000, 'user'),
      message('c', 'pnpm test', now - 40_000, 'tool', { kind: 'call', toolName: 'Bash', callId: 'c', sourceCwd: '/projects/work' }),
      message('a', '测试通过，正在写发布说明', now - 30_000)),
  },
}

function fakeSettings(start: Partial<ExplainSettings> = {}, sensitive: readonly string[] = []) {
  let explain: ExplainSettings = { enabled: false, projects: [], sensitiveWords: [], monthTokens: 12_000, monthLimit: 2_000_000, month: '2026-12', ...start }
  const get = async () => ({ version: '5.22.0', disabled: [], extraCodexHomes: [], explain })
  const change = (next: Partial<ExplainSettings>) => { explain = { ...explain, ...next }; return get() }
  const bridge = {
    get, set: vi.fn(get),
    setExplain: vi.fn(async (enabled: boolean) => change({ enabled })),
    addExplainProject: vi.fn(async (cwd: string) => sensitive.includes(cwd) ? { ok: false as const, reason: 'sensitive' as const } : change({ projects: [...explain.projects, cwd] })),
    removeExplainProject: vi.fn(async (cwd: string) => change({ projects: explain.projects.filter(item => item !== cwd) })),
    addExplainWord: vi.fn(async (word: string) => change({ sensitiveWords: [...explain.sensitiveWords, word] })),
    removeExplainWord: vi.fn(async (word: string) => change({ sensitiveWords: explain.sensitiveWords.filter(item => item !== word) })),
  } satisfies MonitorSettingsBridge
  return bridge
}

async function mount(explain: ExplainBridge | undefined, settings: MonitorSettingsBridge = fakeSettings(), extra: Partial<WorkbenchShellProps> = {}) {
  const app = (data: MonitorSnapshot) => <WorkbenchShell t={t} explain={explain} settingsBridge={settings} useMonitor={select => select(data)}
    useActivity={select => select({ steps: [], files: [], trace: [], file: null, failed: false, sending: false })}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} {...extra} />
  const shell = render(app(snapshot))
  await act(async () => {})
  const fold = shell.container.querySelector<HTMLElement>('[data-monitor-region="stuck"] > button[aria-expanded="false"]')
  if (fold) await act(async () => fireEvent.click(fold))
  const card = () => within(shell.getByRole('region', { name: '等你处理' }).querySelector<HTMLElement>('article')!)
  const row = () => within(shell.container.querySelector<HTMLElement>('[data-running-session="work"]')!.closest('li')!)
  const click = async (el: HTMLElement) => { await act(async () => { fireEvent.click(el) }) }
  return { shell, card, row, click, update: (data: MonitorSnapshot) => shell.rerender(app(data)) }
}
const answers = (...results: ExplainResult[]) => {
  const fn = vi.fn<ExplainBridge>()
  for (const result of results) fn.mockResolvedValueOnce(result)
  return fn
}

it.each(['claude', 'codex'] as const)('%s 卡片按提问时的项目授权，同项目放行后才发送', async product => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'explain-source-')))
  onTestFinished(() => rm(home, {recursive: true, force: true}))
  const a = join(home, 'work/a'), b = join(home, 'work/b')
  await mkdir(a, {recursive: true})
  await mkdir(b)
  const settings = (await fakeSettings({enabled: true, projects: [b]}).get()).explain
  const fetch = vi.mocked(net.fetch).mockClear().mockImplementation(async () => Response.json({
    usage: {total_tokens: 1}, output: [{content: [{type: 'output_text', text: '等待确认'}]}],
  }))
  const host = createExplainer({currentExplain: () => settings, projectAliases: () => new Map(), reserveExplain: () => 'test', settleExplain: vi.fn()}, keys)
  const explain = vi.fn<ExplainBridge>(host.explain)
  const {card, click, update} = await mount(explain)
  for (const source of [a, b, '']) {
    const questions = [{question: '何时发布？', options: [{label: '稍后'}]}]
    const rows = product === 'claude' ? [
      {type: 'assistant', cwd: source, message: {content: [{type: 'tool_use', name: 'AskUserQuestion', id: 'ask', input: {questions}}]}},
      {type: 'system', cwd: b},
    ] : [
      {type: 'session_meta', payload: {id: 'thread', cwd: b}},
      {type: 'response_item', payload: {type: 'function_call', cwd: source, name: 'request_user_input', call_id: 'ask', arguments: JSON.stringify({questions})}},
      {type: 'turn_context', payload: {cwd: b}},
    ]
    const draft = createDraft({product, path: '/fixture', identity: source})
    for (const row of rows) ingestLines(draft, JSON.stringify({...row, timestamp: new Date(now).toISOString()}) + '\n', now)
    const data = publishDrafts([draft], now)
    expect(data.sessions[0]?.cwd).toBe(b)
    update(data)
    if (!source) {
      expect(card().queryByRole('button', {name: '帮我解读'})).toBeNull()
      expect(explain).toHaveBeenCalledTimes(2)
      continue
    }
    await click(card().getByRole('button', {name: '帮我解读'}))
    expect.soft(explain.mock.lastCall?.[0].cwd).toBe(source)
    expect.soft(await explain.mock.results.at(-1)?.value).toMatchObject(source === a ? {ok: false, reason: 'project'} : {ok: true})
    expect(fetch).toHaveBeenCalledTimes(source === a ? 0 : 1)
  }
})

it('没有解读入口时不出现两个按钮', async () => {
  const { shell } = await mount(undefined)
  expect(shell.queryByRole('button', { name: '帮我解读' })).toBeNull()
  expect(shell.queryByRole('button', { name: '在干什么' })).toBeNull()
})

it('卡片点了才解读：先显示正在解读，成功后原样显示纯文本，再点收起、再展开都不重复调用', async () => {
  let finish = (_result: ExplainResult) => {}
  const explain = vi.fn<ExplainBridge>(() => new Promise((resolve) => { finish = resolve }))
  const { card, click } = await mount(explain)
  expect(explain).not.toHaveBeenCalled()
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByRole('status').textContent).toBe('正在解读…')
  await act(async () => finish({ ok: true, text: '它在问重试次数。\n建议选 3 次，见 https://example.com', cached: false }))
  const result = card().getByRole('status')
  expect(result.textContent).toBe('它在问重试次数。\n建议选 3 次，见 https://example.com')
  expect(result.querySelector('a')).toBeNull()
  const request = explain.mock.calls[0]![0]
  expect(request).toEqual({kind: 'card', cwd: '/projects/build', parts: {
    questions: [{question: '重试 3 次还是 5 次？', options: [{label: '3 次'}, {label: '5 次'}]}],
  }})
  await click(card().getByRole('button', { name: '收起解读' }))
  expect(card().queryByRole('status')).toBeNull()
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByRole('status').textContent).toContain('它在问重试次数')
  expect(explain).toHaveBeenCalledTimes(1)
})

it.each([
  ['sensitive', '含敏感信息，未发送，请直接看原会话'], ['budget', '本月解读用量已到上限，下月 1 号恢复'], ['network', '连不上解读服务，请检查网络或代理后重试'],
  ['ownKey', '自己的 OpenAI 密钥未填写或读不到，请到设置里保存密钥'], ['harnessKey', 'DeepSeek Harness 桌面应用里没有可用的 OpenAI 密钥，可以到设置里改用自己的密钥'],
  ['keyRejected', 'OpenAI 不接受这份密钥，可能已失效或被停用，请换一份'], ['keyChanged', '使用的密钥已更改，请重新解读'],
  ['quota', 'OpenAI 账户额度不足'], ['timeout', '解读超时，请稍后再试'], ['busy', '解读正忙，请几秒后再试'], ['invalid', '解读没能生成，请稍后再试'],
] as const)('失败 %s 时卡片和运行行都说人话', async (reason, text) => {
  const explain = vi.fn<ExplainBridge>(async () => ({ ok: false, reason }))
  const { card, row, click } = await mount(explain)
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByText(text)).toBeTruthy()
  if (reason === 'sensitive') expect(card().getByRole('button', {name: '去设置'})).toBeTruthy()
  if (['network', 'timeout', 'busy', 'invalid'].includes(reason)) expect(card().getByRole('button', {name: '重试'})).toBeTruthy()
  await click(row().getByRole('button', { name: '在干什么' }))
  expect(row().getByText(text)).toBeTruthy()
  if (['ownKey', 'harnessKey', 'keyRejected'].includes(reason)) {
    expect(card().getByRole('button', {name: '去设置'})).toBeTruthy()
    expect(row().getByRole('button', {name: '去设置'})).toBeTruthy()
  }
})

it('解读入口本身出错时按看不懂处理，再点一次会重试', async () => {
  const explain = vi.fn<ExplainBridge>().mockRejectedValueOnce(new Error('ipc')).mockResolvedValueOnce({ ok: true, text: '好了', cached: false })
  const { card, click } = await mount(explain)
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByText('解读没能生成，请稍后再试')).toBeTruthy()
  await click(card().getByRole('button', { name: '重试' }))
  expect(card().getByRole('status').textContent).toBe('好了')
})

it('没打开时引导去设置页', async () => {
  const { shell, card, click } = await mount(answers({ ok: false, reason: 'off' }))
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByRole('alert').textContent).toContain('「帮我解读」还没开，请先去设置打开')
  await click(card().getByRole('button', { name: '去设置' }))
  expect(shell.container.querySelector('[data-monitor-region="settings"]')).toBeTruthy()
  expect(shell.getByRole('switch', { name: '帮我解读' })).toBeTruthy()
})

it('项目没放行时可以当场放行，放行后接着解读', async () => {
  const settings = fakeSettings({ enabled: true })
  const explain = answers({ ok: false, reason: 'project' }, { ok: true, text: '在等你选重试次数', cached: false })
  const { card, click } = await mount(explain, settings)
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByRole('alert').textContent).toContain('这个项目还没允许解读')
  await click(card().getByRole('button', { name: '允许此项目解读' }))
  expect(settings.addExplainProject).toHaveBeenCalledExactlyOnceWith('/projects/build')
  expect(card().getByRole('status').textContent).toBe('在等你选重试次数')
  expect(explain).toHaveBeenCalledTimes(2)
})

it.each(['收起', '改题'])('允许项目返回前%s不会自动发起解读', async change => {
  const settings = fakeSettings({enabled: true})
  const pending = Promise.withResolvers<void>()
  const save = settings.addExplainProject.getMockImplementation()!
  settings.addExplainProject.mockImplementationOnce(async cwd => { await pending.promise; return save(cwd) })
  const explain = answers({ok: false, reason: 'project'}, {ok: true, cached: false, text: '过时的解读'})
  const {card, click, update} = await mount(explain, settings)
  await click(card().getByRole('button', {name: '帮我解读'}))
  await click(card().getByRole('button', {name: '允许此项目解读'}))
  if (change === '收起') await click(card().getByRole('button', {name: '收起解读'}))
  else update({...snapshot, conversations: {...snapshot.conversations, build: view('build', message('a', '何时发布？', now - 60_000, 'assistant', {sourceCwd: '/projects/build'}))}})
  await act(async () => pending.resolve())
  expect(explain).toHaveBeenCalledOnce()
  expect(card().getByRole('button', {name: '帮我解读'})).toBeTruthy()
})

it('含敏感信息的项目放行被拒时说明原因，不再给放行按钮', async () => {
  const settings = fakeSettings({ enabled: true }, ['/projects/build'])
  const explain = answers({ ok: false, reason: 'project' })
  const { card, click } = await mount(explain, settings)
  await click(card().getByRole('button', { name: '帮我解读' }))
  await click(card().getByRole('button', { name: '允许此项目解读' }))
  expect(card().getByText('项目路径含敏感信息或自定义敏感词，无法允许解读')).toBeTruthy()
  expect(card().queryByRole('button', { name: '允许此项目解读' })).toBeNull()
  expect(explain).toHaveBeenCalledTimes(1)
})

it('「在干什么」在运行行下方展开结果，不触发整行跳转；内容没变再点不重复调用', async () => {
  const explain = vi.fn<ExplainBridge>(async () => ({ ok: true, text: '正在写发布说明', cached: false }))
  const { shell, row, click } = await mount(explain)
  await click(row().getByRole('button', { name: '在干什么' }))
  expect(row().getByRole('status').textContent).toBe('正在写发布说明')
  expect(shell.queryByText(zh['monitor.focused'])).toBeNull()
  expect(shell.container.querySelector('[data-monitor-region="events"]')).toBeTruthy()
  const request = explain.mock.calls[0]![0]
  expect(request).toEqual({kind: 'activity', cwd: '/projects/work', parts: {sequence: ['command'], idleMinutes: 0,
    failureCount: 0, lastFailed: false, consecutiveFailures: false, sameTypeRetry: false}})
  await click(row().getByRole('button', { name: '收起' }))
  expect(row().queryByRole('status')).toBeNull()
  await click(row().getByRole('button', { name: '在干什么' }))
  expect(row().getByRole('status').textContent).toBe('正在写发布说明')
  expect(explain).toHaveBeenCalledTimes(1)
})

it('卡片保留原始题干和选项，工具正文和普通回复不进入解读', async () => {
  const long = '问'.repeat(9000) + '月亮馆'
  const log = { identity: 'fixture', path: '/fixture', product: 'claude' as const }
  const questions = [{ header: '发布', question: '何时发布', multiSelect: false, options: [{ label: '稍后', description: long }] },
    { question: '通知谁', multiSelect: true, options: [{label: '项目组', description: '邮件通知'}] }]
  const record = { type: 'assistant', cwd: '/s', timestamp: now, message: {content: [{type: 'tool_use', name: 'AskUserQuestion', id: 'q', input: {questions}}]} }
  const draft = createDraft(log)
  ingestLines(draft, JSON.stringify(record) + '\n', now)
  const point = nativePoints(publishDrafts([draft], now).sessions, {}, now)[0]!
  expect(JSON.stringify(point.native)).not.toContain('月亮馆')
  expect(cardExplainParts(point)).toEqual({questions: [
    {question: '何时发布', options: [{multi: false, label: '稍后', description: long}]},
    {question: '通知谁', options: [{multi: true, label: '项目组', description: '邮件通知'}]},
  ]})
  const contents = [record, { type: 'user', timestamp: now, message: {content: [{type: 'tool_result', tool_use_id: 'q', is_error: true, content: long}]} }]
    .map(row => JSON.stringify(row) + '\n').join('')
  const buffer = Buffer.from(contents)
  const conversation = await pollConversation({ read: async (_path, offset, max) => {
    const part = buffer.subarray(offset, offset + max)
    return { data: part, bytes: part.length, size: buffer.length, version: '1' }
  } }, createConversationCursor('s', log))
  expect(JSON.stringify(conversation)).not.toContain('月亮馆')
  const {parts: activity} = activityExplainSnapshot(session('s', 'claude'), conversation, now)
  expect(activity).toMatchObject({sequence: ['other'], failureCount: 1, lastFailed: true})
  expect(JSON.stringify(activity)).not.toContain(long)
  const plain = {key: 'k', kind: 'question' as const, at: now, text: '私有的运行说明。允许继续吗？', session: session('s', 'codex')}
  expect(cardExplainParts(plain)).toEqual({questions: [{question: '允许继续吗？', options: []}]})
})

it('来源目录未知的卡片和没有任何可用目录的活动隐藏解读入口', async () => {
  const { shell, update } = await mount(answers())
  update({ ...snapshot, sessions: snapshot.sessions.map(item => item.id === 'work' ? {...item, cwd: ''} : item),
    conversations: {build: view('build', message('a', '选择哪个？', now - 60_000))} })
  expect(shell.queryByRole('button', { name: '帮我解读' })).toBeNull()
  expect(shell.queryByRole('button', { name: '在干什么' })).toBeNull()
})

it.each(['claude', 'codex'] as const)('%s 末问保留提问记录的目录，补齐时间或切换会话目录都不改授权', async product => {
  const text = '待你处理：何时发布？'
  const timestamp = new Date(now).toISOString()
  const records = product === 'claude' ? [
    {type: 'system', cwd: '/work/a'},
    {type: 'assistant', timestamp, message: {content: [{type: 'text', text}]}},
    {type: 'system', cwd: '/work/b'},
  ] : [
    {type: 'session_meta', payload: {id: 'demo', cwd: '/work/a'}},
    {type: 'event_msg', payload: {type: 'exec_command_end', cwd: '/work/b', command: 'pwd', exit_code: 0}},
    {type: 'event_msg', payload: {type: 'agent_message', message: text}},
    {type: 'session_meta', payload: {id: 'demo', cwd: '/work/b'}},
    {type: 'response_item', timestamp, payload: {type: 'message', role: 'assistant', content: [{type: 'output_text', text}]}},
  ]
  const log = {product, path: '/fixture', identity: 'q'}
  const raw = records.map(row => JSON.stringify(row) + '\n').join('')
  const draft = createDraft(log)
  ingestLines(draft, raw, now)
  const data = publishDrafts([draft], now)
  const session = data.sessions[0]!
  const bytes = Buffer.from(raw)
  const conversation = await pollConversation({read: async (_path, offset, max) => {
    const part = bytes.subarray(offset, offset + max)
    return {data: part, bytes: part.length, size: bytes.length, version: '1'}
  }}, createConversationCursor(session.id, log))
  expect(session).toMatchObject({cwd: '/work/b', decisionMessage: {sourceCwd: '/work/a'}})
  expect(conversation.messages.at(-1)).toMatchObject({sourceCwd: '/work/a', text})
  const explain = answers({ok: true, text: '确认发布时间', cached: false})
  const {card, click, update} = await mount(explain)
  update({...data, conversations: {[session.id]: conversation}})
  await click(card().getByRole('button', {name: '帮我解读'}))
  expect(explain.mock.lastCall?.[0]).toMatchObject({kind: 'card', cwd: '/work/a'})
})

it('中台请求只用匹配回执的来源目录，只剩会话关联时无法解读', () => {
  const ask = {title: '发布', text: '何时发布？', options: ['现在', '稍后']}
  const card: HubCard = {...ask, id: 1, version: 1, kind: 'ask', createdAt: now, digest: 'q', serviceId: 'local', recommend: null}
  const draft = createDraft({product: 'claude', path: '/fixture', identity: 'q'})
  const text = '```agent-autoloop\n' + JSON.stringify({ask: [ask]}) + '\n```'
  ingestLines(draft, JSON.stringify({type: 'assistant', cwd: '/work/a', timestamp: now, message: {content: [{type: 'text', text}]}}) + '\n' +
    JSON.stringify({type: 'system', cwd: '/work/b'}), now)
  const {sessions} = publishDrafts([draft], now)
  const {owners, waitingMessages} = sessionRequests(sessions, {}, [card])
  const [point] = stuckPoints(sessions, waitingMessages, owners, [card], {}, {}, now)
  expect(point).toMatchObject({kind: 'request', sourceCwd: '/work/a', session: {cwd: '/work/b'}})
  const savedPoint = (views: Record<string, MonitorConversation>) =>
    stuckPoints(sessions, waitingMessages, new Map(), [card], views, {[point!.key]: {origin: point!.origin}}, now)[0]
  const saved = savedPoint({})
  expect(saved?.session).toBe(sessions[0])
  expect(saved?.sourceCwd).toBeUndefined()
  const owner = owners.get(card)!
  expect(savedPoint({[owner.session.id]: view(owner.session.id, owner.message)})?.sourceCwd).toBe('/work/a')
  expect(savedPoint({[owner.session.id]: view(owner.session.id, {...owner.message, text: '其他回执'})})?.sourceCwd).toBeUndefined()
})

it('活动按钮随最近十二步取目录，有已知步骤但最后一步目录未知时隐藏', async () => {
  const explain = answers({ok: true, cached: false, text: '运行中'}, {ok: true, cached: false, text: '继续运行'})
  const {row, click, update} = await mount(explain)
  const calls = Array.from({length: 13}, (_, i) => message('c' + i, '', now - 13 + i, 'tool', {
    kind: 'call', toolName: 'Read', ...(i === 0 && {sourceCwd: '/work/a'}),
  }))
  const show = (messages: MonitorMessage[]) => update({...snapshot, conversations: {...snapshot.conversations, work: view('work', ...messages)}})
  show(calls)
  expect(row().queryByRole('button', {name: '在干什么'})).toBeNull()
  show([...calls.slice(0, -2), {...calls.at(-2)!, sourceCwd: '/work/a'}, {...calls.at(-1)!, sourceCwd: '/work/b'}])
  await click(row().getByRole('button', {name: '在干什么'}))
  expect(explain.mock.lastCall?.[0].cwd).toBe('/work/b')
  show(calls.slice(0, 12))
  expect(row().queryByRole('button', {name: /^(在干什么|收起)$/u})).toBeNull()
  expect(explain).toHaveBeenCalledOnce()
})

it('子会话可在界面显示父标题，活动解读不传标题', async () => {
  const explain = answers({ ok: true, cached: false, text: '在构建' })
  const { click, row, update } = await mount(explain)
  update({ ...snapshot, sessions: snapshot.sessions.map(item => item.id === 'work'
    ? { ...item, parentId: 'build', title: 'work', prompt: '' } : { ...item, title: '月亮馆年度书单' }) })
  expect(row().getByRole('button', { name: /月亮馆年度书单/u })).toBeTruthy()
  await click(row().getByRole('button', { name: '在干什么' }))
  expect(explain.mock.calls[0]?.[0].parts).not.toHaveProperty('title')
  expect(JSON.stringify(explain.mock.calls[0])).not.toContain('月亮馆')
})

it('同一卡号改题后不显示旧解读，点击才重新请求', async () => {
  const explain = answers({ ok: true, text: '第一版解读', cached: false }, { ok: true, text: '第二版解读', cached: false })
  const { card, click, update } = await mount(explain)
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByText('第一版解读')).toBeTruthy()
  update({ ...snapshot, conversations: { ...snapshot.conversations, build: view('build', message('a', '重试 3 次还是 8 次？', now - 60_000, 'assistant', {sourceCwd: '/projects/build'})) } })
  expect(card().queryByText('第一版解读')).toBeNull()
  expect(explain).toHaveBeenCalledTimes(1)
  await click(card().getByRole('button', { name: '帮我解读' }))
  expect(card().getByText('第二版解读')).toBeTruthy()
  expect(explain.mock.calls[1]?.[0].parts).toMatchObject({questions: [{options: [{label: '3 次'}, {label: '8 次'}]}]})
})

it('解读未生成正文时也刷新用量，小于一千的用量显示 <0.1', async () => {
  const settings = fakeSettings()
  const original = await settings.get()
  settings.get = vi.fn().mockResolvedValueOnce(original).mockResolvedValue({ ...original, explain: { ...original.explain, monthTokens: 57 } })
  const { shell, card, click } = await mount(async () => {
    window.dispatchEvent(new Event('monitor-settings-changed'))
    return { ok: false, reason: 'invalid' }
  }, settings)
  await click(card().getByRole('button', { name: '帮我解读' }))
  await click(shell.getAllByRole('button', { name: '设置' })[0]!)
  expect(shell.getByText('已用 <0.1万 / 200万')).toBeTruthy()
})
it('设置页：开关、放行的项目、敏感词和本月用量', async () => {
  const settings = fakeSettings({ projects: ['/projects/build'], sensitiveWords: ['合同'] })
  const { shell, click } = await mount(undefined, settings)
  await click(shell.getAllByRole('button', { name: '设置' })[0]!)
  const group = within(await shell.findByRole('region', { name: '帮我解读' }))
  expect(group.getByText('已用 1.2万 / 200万')).toBeTruthy()
  const toggle = group.getByRole<HTMLInputElement>('switch', { name: '帮我解读' })
  expect(toggle.checked).toBe(false)
  await click(toggle)
  expect(settings.setExplain).toHaveBeenCalledExactlyOnceWith(true)
  expect(group.getByRole<HTMLInputElement>('switch', { name: '帮我解读' }).checked).toBe(true)

  expect(group.getByText('build').getAttribute('title')).toBe('/projects/build')
  await click(group.getByRole('button', { name: '移除 build' }))
  expect(settings.removeExplainProject).toHaveBeenCalledExactlyOnceWith('/projects/build')
  expect(group.queryByText('build')).toBeNull()
  expect(group.getByText('还没有已允许的项目。点「帮我解读」或「在干什么」后按提示允许即可添加')).toBeTruthy()

  const input = group.getByRole<HTMLInputElement>('textbox', { name: '添加敏感词' })
  const add = group.getByRole<HTMLButtonElement>('button', { name: '添加' })
  expect(input.placeholder).toBe('输入要拦截的词，例如客户简称')
  fireEvent.change(input, { target: { value: ' 合同' } })
  expect(group.getByText('已在列表中')).toBeTruthy()
  expect(add.disabled).toBe(true)
  expect(settings.addExplainWord).not.toHaveBeenCalled()
  fireEvent.change(input, { target: { value: ' 示例书单 ' } })
  await act(async () => { fireEvent.submit(input.closest('form')!) })
  expect(settings.addExplainWord).toHaveBeenCalledExactlyOnceWith('示例书单')
  expect(group.getByText('示例书单')).toBeTruthy()
  expect(group.getByRole<HTMLInputElement>('textbox', { name: '添加敏感词' }).value).toBe('')
  await click(group.getByRole('button', { name: '移除 合同' }))
  expect(settings.removeExplainWord).toHaveBeenCalledExactlyOnceWith('合同')
  expect(group.queryByText('合同')).toBeNull()
})

it.each([false, true])('设置页按安装状态显示来源，只在保存时传密钥（已安装 %s）', async installed => {
  const home = await mkdtemp(join(tmpdir(), 'explain-key-view-'))
  vi.stubEnv('DSH_HOME', join(home, '.dsh'))
  onTestFinished(() => vi.unstubAllEnvs())
  onTestFinished(() => rm(home, {recursive: true, force: true}))
  let keySource: ExplainKeySource | undefined
  const keys = createExplainKeys(home, async () => installed, {
    get keySource() { return keySource }, setKeySource(source) { keySource = source },
  })
  const explainKey = vi.fn<NonNullable<MonitorSettingsBridge['explainKey']>>((...args) => keys.manage(args))
  const {shell, click} = await mount(undefined, {...fakeSettings(), explainKey})
  await click(shell.getAllByRole('button', {name: '设置'})[0]!)
  const group = within(await shell.findByRole('region', {name: '帮我解读'}))
  const own = await group.findByRole<HTMLInputElement>('radio', {name: '自己的 OpenAI 密钥'})
  if (installed) {
    expect(group.getByRole<HTMLInputElement>('radio', {name: '沿用 DeepSeek Harness 桌面应用已存的密钥'}).checked).toBe(true)
    expect(group.getByText('DeepSeek Harness 桌面应用里没有可用的 OpenAI 密钥，可以改用自己的密钥')).toBeTruthy()
    await click(own)
  } else {
    expect(group.queryByRole('radio', {name: '沿用 DeepSeek Harness 桌面应用已存的密钥'})).toBeNull()
    expect(own.checked).toBe(true)
  }
  const missing = '还没填写密钥，填好后点「保存」'
  expect(await group.findByText(missing)).toBeTruthy()
  expect(group.queryByText(/正在使用：/)).toBeNull()
  expect(group.getByText('密钥只存在这台电脑上，只有你的电脑账户能读，没有加密。')).toBeTruthy()
  const input = () => group.getByLabelText<HTMLInputElement>('自己的 OpenAI 密钥', {selector: 'input[type="password"]'})
  const warning = '解读只用选中的这份，不会改用另一份'
  expect(!!group.queryByText(warning)).toBe(installed)
  expect(input().placeholder).toBe('粘贴以 sk- 开头的密钥')
  explainKey.mockClear()
  fireEvent.change(input(), {target: {value: 'synthetic-ui-key'}})
  expect(explainKey).not.toHaveBeenCalled()
  await click(group.getByRole('button', {name: '保存'}))
  expect(await group.findByText('已保存')).toBeTruthy()
  expect(explainKey).toHaveBeenCalledExactlyOnceWith('save', 'synthetic-ui-key')
  expect(group.getByText('正在使用：自己的密钥')).toBeTruthy()
  expect(group.queryByText(warning)).toBeNull()
  await click(group.getByRole('button', {name: '更换'}))
  expect(input().value).toBe('')
  const invalid = async () => {
    fireEvent.change(input(), {target: {value: '无效 密钥'}})
    await click(group.getByRole('button', {name: '保存'}))
    expect((await group.findByRole('alert')).textContent).toContain('密钥格式无效')
  }
  await invalid()
  await click(group.getByRole('button', {name: '取消'}))
  expect(group.queryByRole('alert')).toBeNull()
  await click(group.getByRole('button', {name: '更换'}))
  expect(group.queryByRole('alert')).toBeNull()
  await invalid()
  fireEvent.change(input(), {target: {value: 'synthetic-replacement'}})
  expect(group.queryByRole('alert')).toBeNull()
  await click(group.getByRole('button', {name: '保存'}))
  // 删除不和「更换」并排，点开更换才有；还要再确认一次，默认停在「不删」。
  await waitFor(() => expect(group.getByRole('button', {name: '更换'})).toBeTruthy())
  expect(group.queryByRole('button', {name: /删除/u})).toBeNull()
  await click(group.getByRole('button', {name: '更换'}))
  await click(group.getByRole('button', {name: '删除已存的密钥'}))
  expect(document.activeElement?.textContent).toBe('不删')
  await click(group.getByRole('button', {name: '不删'}))
  expect(group.queryByText(missing)).toBeNull()
  await click(group.getByRole('button', {name: '删除已存的密钥'}))
  await click(group.getByRole('button', {name: '删除'}))
  await group.findByText(missing)
  expect(!!group.queryByText(warning)).toBe(installed)
  expect(input().value).toBe('')
})

it.each([
  ['harness', false, false, false, 'DeepSeek Harness 桌面应用里没有可用的 OpenAI 密钥，可以改用自己的密钥'],
  ['own', true, true, false, '已保存的密钥读不出来，请重新保存'],
  ['harness', true, false, true, '正在使用：DeepSeek Harness 桌面应用已存的密钥'],
] as const)('所选来源 %s 与安装状态 %s 对应正确的单选项和提示', async (source, harnessInstalled, ownSaved, readable, message) => {
  const status = {source, harnessInstalled, ownSaved, readable}
  const explainKey = async () => ({ok: true as const, status})
  const {shell, click} = await mount(undefined, {...fakeSettings(), explainKey})
  await click(shell.getAllByRole('button', {name: '设置'})[0]!)
  const group = within(await shell.findByRole('region', {name: '帮我解读'}))
  expect(await group.findByText(message)).toBeTruthy()
  const harness = group.getByRole<HTMLInputElement>('radio', {name: '沿用 DeepSeek Harness 桌面应用已存的密钥'})
  expect(harness.checked).toBe(source === 'harness')
  expect(harness.disabled).toBe(!harnessInstalled)
  expect(!!group.queryByText(/正在使用：/)).toBe(readable)
  expect(!!group.queryByText('解读只用选中的这份，不会改用另一份')).toBe(harnessInstalled && !readable)
})

it('主进程没给解读设置时设置页不出现这张卡', async () => {
  const bridge: MonitorSettingsBridge = { get: async () => ({ version: '5.22.0', disabled: [] }), set: async () => ({ version: '5.22.0', disabled: [] }) }
  const { shell, click } = await mount(undefined, bridge)
  await click(shell.getAllByRole('button', { name: '设置' })[0]!)
  await shell.findByText('5.22.0')
  expect(shell.queryByRole('region', { name: '帮我解读' })).toBeNull()
})

it('允许项目时目录已消失，显示目录不可用并停止请求', async () => {
  const settings: MonitorSettingsBridge = { ...fakeSettings(), addExplainProject: async () => ({ ok: false, reason: 'project' }) }
  const explain = answers({ ok: false, reason: 'project' })
  const { card, click } = await mount(explain, settings)
  await click(card().getByRole('button', { name: '帮我解读' }))
  await click(card().getByRole('button', { name: '允许此项目解读' }))
  expect(card().getByText('项目目录不存在或无法读取，请检查会话的工作目录')).toBeTruthy()
  expect(explain).toHaveBeenCalledOnce()
})

it('二审编辑、写入、补丁和命令的原文不进入卡片或运行行的 IPC 参数', () => {
  const calls = [
    ['Edit', {file_path: '/outside/note.txt', old_string: '旧正文标记', new_string: '新正文标记'}],
    ['Write', {file_path: '/outside/note.txt', content: '写入标记'}],
    ['Bash', {command: 'pnpm test 命令参数标记'}], ['apply_patch', '*** Begin Patch\n+补丁标记'],
  ] as const
  const s = session('s', 'claude')
  for (const [toolName, args] of calls) {
    const m = message('c', JSON.stringify(args), now, 'tool', {toolName, kind: 'call', sourceCwd: s.cwd})
    const v = view('s', m, message('r', '回复标记', now))
    const p = {key: 'k', kind: 'native' as const, native: {kind: 'permission' as const, questions: []},
      session: s, decisionId: 'q', messageId: 'c', at: now, text: '等待批准'}
    expect(cardExplainParts(p)).toEqual({questions: [{question: '等待批准', options: []}]})
    const {parts: activity} = activityExplainSnapshot(s, v, now)
    expect(activity.sequence).toHaveLength(1)
    expect(JSON.stringify(activity)).not.toMatch(/标记|outside|note\.txt|pnpm|Edit|Bash|Write|apply_patch/u)
  }
})

it('计划卡只使用批准提示作为题干', () => {
  const proposal = '内部计划正文和私有路径 /private/report.md'
  const point = {key: 'plan', kind: 'native' as const, session: session('s', 'claude'), decisionId: 'plan', at: now, text: proposal,
    native: {kind: 'plan' as const, questions: [{header: '内部标题', question: proposal, multiSelect: false, options: []}]}}
  expect(cardExplainParts(point)).toEqual({questions: [{question: '等你确认计划', options: []}]})
})

it('二审活动分钟或步骤变化保留已展开结果，点击刷新才重新请求', async () => {
  const explain = answers({ok: true, text: '原解读', cached: false}, {ok: true, text: '更新解读', cached: false})
  const { row, click, update } = await mount(explain)
  await click(row().getByRole('button', {name: '在干什么'}))
  vi.mocked(Date.now).mockReturnValue(now + 60_000)
  update({...snapshot})
  expect(row().getByText('有新进展')).toBeTruthy()
  const added = message('next', 'pnpm run build', now + 30_000, 'tool', {kind: 'call', toolName: 'Bash', sourceCwd: '/projects/work'})
  update({...snapshot, conversations: {...snapshot.conversations, work: view('work', added)}})
  expect(row().getByText('原解读')).toBeTruthy()
  expect(explain).toHaveBeenCalledOnce()
  await click(row().getByRole('button', {name: '刷新'}))
  expect(row().getByText('更新解读')).toBeTruthy()
  expect(row().queryByText('有新进展')).toBeNull()
  expect(explain).toHaveBeenCalledTimes(2)
})

it('活动在 IPC 之前去重，只保留最近十二步的动作类型', () => {
  const steps = Array.from({length: 15}, (_, at) => ({id: 'step' + at, sourceCwd: '/s', action: 'command' as const, label: 'npm run task' + at, at, status: 'done' as const}))
  const run = session('s', 'codex', {steps})
  const last = message('last', 'npm run task14', 14, 'tool', {kind: 'call', toolName: 'Bash', sourceCwd: '/s'})
  const {parts} = activityExplainSnapshot(run, view('s', last), now)
  expect(parts.sequence).toEqual(Array(12).fill('command'))
  expect(parts.sameTypeRetry).toBe(false)
  expect(JSON.stringify(parts)).not.toContain('task')
})

it('二审零用量显示 0', async () => {
  const {shell, click} = await mount(undefined, fakeSettings({monthTokens: 0}))
  await click(shell.getAllByRole('button', {name: '设置'})[0]!)
  expect(shell.getByText('已用 0万 / 200万')).toBeTruthy()
})

it.each(['关闭开关', '增加敏感词'])('三审%s后清除已显示结果并丢弃进行中的响应', async change => {
  const settings = fakeSettings({enabled: true})
  const pending = Promise.withResolvers<ExplainResult>()
  const explain = answers({ok: true, cached: false, text: '原卡片解读'})
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ok: false, reason: change === '关闭开关' ? 'off' : 'sensitive'})
  const { card, row, click } = await mount(explain, settings)
  await click(card().getByRole('button', {name: '帮我解读'}))
  await click(row().getByRole('button', {name: '在干什么'}))
  expect(card().getByText('原卡片解读')).toBeTruthy()
  expect(row().getByRole('status')).toBeTruthy()
  await act(async () => {
    if (change === '关闭开关') await settings.setExplain(false)
    else await settings.addExplainWord('重试')
    window.dispatchEvent(new Event('monitor-settings-changed'))
  })
  expect(card().queryByRole('status')).toBeNull()
  await act(async () => pending.resolve({ok: true, cached: false, text: '旧运行结果'}))
  expect(row().queryByRole('status')).toBeNull()
  expect(explain).toHaveBeenCalledTimes(2)
  await click(card().getByRole('button', {name: '帮我解读'}))
  expect(card().getByRole('alert')).toBeTruthy()
  expect(explain).toHaveBeenCalledTimes(3)
})

it('三审活动解读失败后即使分钟变化也只提供重试', async () => {
  const {row, click, update} = await mount(answers({ok: false, reason: 'busy'}))
  await click(row().getByRole('button', {name: '在干什么'}))
  vi.mocked(Date.now).mockReturnValue(now + 60_000)
  update({...snapshot})
  expect(row().getByRole('button', {name: '重试'})).toBeTruthy()
  expect(row().queryByText('有新进展')).toBeNull()
  expect(row().queryByRole('button', {name: '刷新'})).toBeNull()
})

it('加审 7 与 9 同一调用跨回执时间按 ID 合并，命令不传推测路径', () => {
  const s = session('s', 'claude', {steps: [
    {id: 'report', sourceCwd: '/s', callId: 'call', status: 'done', action: 'read', label: '猜测路径', command: 'cat 猜测路径', at: 8},
  ]})
  const {parts} = activityExplainSnapshot(s, view('s', message('m', '{"command":"cat 猜测路径"}', 1, 'tool', {kind: 'call', toolName: 'Bash', callId: 'call', sourceCwd: '/s'}),
    message('result', 'ok', 8, 'tool', {kind: 'result', status: 'done', callId: 'call', sourceCwd: '/s'})), now)
  expect(parts).toMatchObject({sequence: ['command'], lastFailed: false})
  expect(JSON.stringify(parts)).not.toMatch(/猜测路径|cat/u)
})

it('Codex 日志的调用与回执在本机合并，路径和命令不进入解读', async () => {
  const log = {identity: 'rollout', path: '/fixture', product: 'codex' as const}
  const row = (type: string, payload: object, i: number) => ({type, payload, timestamp: new Date(now + i).toISOString()})
  const records = [
    row('session_meta', {id: 'demo', cwd: '/session'}, 0),
    row('response_item', {type: 'function_call', name: 'read_file', call_id: 'read', cwd: '/tool', arguments: JSON.stringify({path: 'log.txt', workdir: 'sub'})}, 1),
    row('response_item', {type: 'function_call', name: 'exec_command', call_id: 'sh', arguments: JSON.stringify({cmd: 'cat guessed.txt', workdir: '/elsewhere'})}, 2),
    row('event_msg', {type: 'exec_command_end', call_id: 'sh', command: ['cat', 'guessed.txt'], exit_code: 0}, 3),
    row('response_item', {type: 'function_call_output', call_id: 'sh', output: 'Process exited with code 0'}, 4),
  ]
  const raw = records.map(record => JSON.stringify(record) + '\n').join('')
  const draft = createDraft(log)
  ingestLines(draft, raw, now)
  const s = publishDrafts([draft], now).sessions[0]!
  const bytes = Buffer.from(raw)
  const conversation = await pollConversation({read: async (_path, offset, max) => {
    const chunk = bytes.subarray(offset, offset + max)
    return {data: chunk, bytes: chunk.length, size: bytes.length, version: '1'}
  }}, createConversationCursor(s.id, log))
  const {parts} = activityExplainSnapshot(s, conversation, now)
  expect(parts.sequence).toEqual(['command'])
  expect(JSON.stringify(parts)).not.toMatch(/guessed|log\.txt|elsewhere|cat|\/tool/u)
})

it('加审 9 时间与动作相同的不同调用分别计入，晚到的无状态回执参与最近十二步排序', () => {
  const calls = Array.from({length: 14}, (_, i) => message('m' + i, '{}', now + (i >> 1), 'tool',
    {kind: 'call', sourceCwd: '/s', toolName: i === 0 ? 'Write' : 'Read', callId: 'c' + i}))
  const receipt = message('r', '', now + 50, 'tool', {kind: 'result', callId: 'c0'})
  const {parts} = activityExplainSnapshot(session('s', 'codex'), view('s', receipt, ...calls), now + 60)
  expect(parts.sequence).toEqual([...Array(11).fill('read'), 'write'])
})

it('来源审查：活动只统计最后一步项目，全部未知隐藏，零步只用核实目录', () => {
  const calls = ['/a', undefined, '/b', '/a', '/b'].map((sourceCwd, i) => message(String(i), '', now + i, 'tool',
    {kind: 'call', sourceCwd, toolName: i === 4 ? 'Write' : 'Read', status: i < 2 ? 'error' : 'done'}))
  const s = session('s', 'claude', {cwd: '/display', verifiedCwd: '/verified'})
  expect(activityExplainSnapshot(s, view('s', ...calls), now)).toMatchObject({cwd: '/b', parts: {sequence: ['read', 'write'], failureCount: 0}})
  expect(activityExplainSnapshot(s, view('s', calls[1]!), now).cwd).toBe('')
  expect(activityExplainSnapshot(s, undefined, now).cwd).toBe('')
})

it('来源审查：允许时展示将保存的目录，重试沿用点击时的活动快照', async () => {
  const settings = fakeSettings({enabled: true})
  const explain = answers({ok: false, reason: 'project'}, {ok: true, text: '完成', cached: false})
  const {row, click, update} = await mount(explain, settings)
  const cwd = '/Users/test/Documents/demo'
  document.documentElement.dataset.home = '/Users/test'
  try {
    update({...snapshot, sessions: snapshot.sessions.map(s => ({...s, cwd})), conversations: {work: view('work', message('x', '', now, 'tool', {kind: 'call', toolName: 'Read', sourceCwd: cwd}))}})
    await click(row().getByRole('button', {name: '在干什么'}))
    expect.soft(row().getByRole('alert').textContent).toContain('~/Documents/demo')
    vi.mocked(Date.now).mockReturnValue(now + 120000)
    await click(row().getByRole('button', {name: '允许此项目解读'}))
    expect(settings.addExplainProject).toHaveBeenCalledWith(cwd)
    expect(explain.mock.calls[1]).toEqual(explain.mock.calls[0])
  } finally { delete document.documentElement.dataset.home }
})

it('来源审查：未知来源卡不显示会话当前的项目名', async () => {
  const {card, update} = await mount(answers())
  update({...snapshot, sessions: snapshot.sessions.map(s => ({...s, cwd: '/work/错误项目'})), conversations: {build: view('build', message('a', '继续吗？', now))}})
  expect(card().queryByText(/错误项目/u)).toBeNull()
})

it.each(['claude', 'antigravity'] as const)('来源审查：%s 大日志同项目尾窗仍显示「在干什么」并按该项目请求', async product => {
  const padding = '{}'.padEnd(MONITOR_READ_MAX) + '\n'
  const call = product === 'claude'
    ? {type: 'assistant', timestamp: now, message: {content: [{type: 'tool_use', id: 'tool', name: 'Other'}]}}
    : {source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', timestamp: now, tool_calls: [{id: 'tool', name: 'Other'}]}
  const bytes = Buffer.from('{"cwd":"/work/a"}\n' + padding + padding + JSON.stringify(call) + '\n')
  const log = {product, identity: 'large', path: '/fixture', stamp: '1', size: bytes.length}
  const bridge = {files: async () => [log], health: async () => null, readText: async () => null,
    read: async (_path: string, offset: number, max: number) => {
      const chunk = bytes.subarray(offset, offset + max)
      return {data: chunk, bytes: chunk.length, size: bytes.length, version: log.stamp}
    }}
  const cursors = new Map<string, LogCursor>()
  const data = await pollMonitor(bridge, cursors, now)
  const s = data.sessions[0]!
  const c = cursors.get(log.path)!
  const conversation = await pollConversation(bridge, createConversationCursor(s.id, log), log, c.windowHistory, c.draft.agSteps, c.claudeWindow)
  const explain = answers({ok: true, text: '正在运行工具', cached: false})
  const {shell, click, update} = await mount(explain)
  update({...data, conversations: {[s.id]: conversation}})
  await click(shell.getByRole('button', {name: '在干什么'}))
  expect(explain.mock.lastCall?.[0]).toMatchObject({cwd: '/work/a', parts: {sequence: ['other']}})
})

it.each([true, false])('二轮审查：Antigravity 空调用编号的题按自身项目授权，有步骤号=%s', async indexed => {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ag-explain-')))
  onTestFinished(() => rm(base, {recursive: true, force: true}))
  const a = join(base, 'a'), b = join(base, 'b')
  await Promise.all([mkdir(a), mkdir(b)])
  const record = (step: number, tool_calls: object[]) => ({source: 'MODEL', type: 'PLANNER_RESPONSE', timestamp: now,
    ...(indexed && {step_index: step}), tool_calls})
  const read = {call_id: '', name: 'read_file', args: {path: 'file'}}
  const rows = [{cwd: b}, record(7, [read]), {cwd: a},
    record(8, [{call_id: '', name: 'ask_question', args: {questions: [{question: '何时发布？'}]}}, read])]
  const bytes = Buffer.from(rows.map(r => JSON.stringify(r) + '\n').join(''))
  const log = {product: 'antigravity' as const, path: '/fixture', identity: 'ag'}
  const draft = createDraft(log)
  ingestLines(draft, bytes.toString(), now)
  const data = publishDrafts([draft], now)
  const s = data.sessions[0]!
  const conversation = await pollConversation({read: async (_path, offset, max) => {
    const chunk = bytes.subarray(offset, offset + max)
    return {data: chunk, bytes: chunk.length, size: bytes.length, version: '1'}
  }}, createConversationCursor(s.id, log))
  expect.soft(s.attention?.sourceCwd).toBe(a)
  const reads = conversation.messages.filter(m => m.toolName === 'read_file')
  expect.soft(reads.map(m => m.sourceCwd)).toEqual([b, a])
  expect.soft(reads.map(m => m.callId)).toEqual(s.steps.map(step => step.callId))
  const settings = (await fakeSettings({enabled: true, projects: [b]}).get()).explain
  const fetch = vi.mocked(net.fetch).mockReset().mockResolvedValue(Response.json({}))
  const explain = vi.fn(createExplainer({currentExplain: () => settings, projectAliases: () => new Map(),
    reserveExplain: () => 'test', settleExplain: vi.fn()}, keys).explain)
  const {card, click, update} = await mount(explain)
  update(data)
  await click(card().getByRole('button', {name: '帮我解读'}))
  expect.soft(await explain.mock.results[0]?.value).toEqual({ok: false, reason: 'project'})
  expect(fetch).not.toHaveBeenCalled()
})

it.each([true, false])('二轮审查：允许项目期间活动更新，仍对原快照显示确认结果，放行=%s', async allowed => {
  const settings = fakeSettings({enabled: true}, allowed ? [] : ['/projects/work'])
  const pending = Promise.withResolvers<void>()
  const save = settings.addExplainProject.getMockImplementation()!
  settings.addExplainProject.mockImplementationOnce(async cwd => { await pending.promise; return save(cwd) })
  const explain = answers({ok: false, reason: 'project'}, {ok: true, cached: false, text: '原步骤的解读'})
  const {row, click, update} = await mount(explain, settings)
  await click(row().getByRole('button', {name: '在干什么'}))
  await click(row().getByRole('button', {name: '允许此项目解读'}))
  update({...snapshot, conversations: {...snapshot.conversations,
    work: view('work', message('new', '', now, 'tool', {kind: 'call', toolName: 'Write', sourceCwd: '/projects/work'}))}})
  await act(async () => pending.resolve())
  if (allowed) {
    expect(explain.mock.calls[1]).toEqual(explain.mock.calls[0])
    expect(row().getByText('原步骤的解读')).toBeTruthy()
  } else {
    expect(row().getByText('项目路径含敏感信息或自定义敏感词，无法允许解读')).toBeTruthy()
    expect(explain).toHaveBeenCalledOnce()
  }
})

it('二轮审查：缺步骤时间只用同项目消息计时，零步骤缺证据时隐藏按钮', async () => {
  const s = session('work', 'claude', {status: 'running', verifiedCwd: '/a', activityAt: now, lastRecordedAt: now})
  const a = message('a', '同项目', now - 600_000, 'assistant', {sourceCwd: '/a'})
  const b = message('b', '另一项目', now, 'assistant', {sourceCwd: '/b'})
  const call = {...message('c', '', 0, 'tool', {kind: 'call', sourceCwd: '/a', toolName: 'Read'}), at: null}
  for (const messages of [[a, b, call], [a, b]]) {
    expect.soft(activityExplainSnapshot(s, view('work', ...messages), now)).toMatchObject({cwd: '/a', lastActivityAt: a.at, parts: {idleMinutes: 10}})
  }
  const undated = {...s, steps: [{id: 's', callId: 'c', at: now, atRecorded: false, sourceCwd: '/a', action: 'read' as const,
    label: '文件', status: 'done' as const}]}
  const receipt = message('r', '', now, 'tool', {kind: 'result', callId: 'c'})
  expect(activityExplainSnapshot(undated, view('work', receipt, a, b), now).lastActivityAt).toBe(a.at)
  const {row, update} = await mount(answers())
  update({...snapshot, sessions: [s], conversations: {work: view('work', b)}})
  expect(row().queryByRole('button', {name: '在干什么'})).toBeNull()
})
