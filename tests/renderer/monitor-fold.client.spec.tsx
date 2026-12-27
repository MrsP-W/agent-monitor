// @vitest-environment jsdom
/** 对话区整理：注入内容折成一行、长回复收起、出处按会话分段。全部用假数据。 */
import { cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { agUser, codexAssistant, codexReplyMarkup, codexUser, emptyReceipt, wrapperSamples } from '../fixtures/conversation-wrappers.ts'
import { MarkdownDelegateProvider } from '../../src/renderer/primitives/markdown/MarkdownDelegate.tsx'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import * as fold from '../../src/renderer/workbench/monitor/fold.ts'
import { FOLD_CHARS, foldAt, humanText, splitInjected } from '../../src/renderer/workbench/monitor/fold.ts'
import { isInternal } from '../../src/renderer/workbench/monitor/prompt-tags.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { createConversationCursor, pollConversation } from '../../src/renderer/workbench/monitor/conversation.ts'
import { groupStream } from '../../src/renderer/workbench/monitor/stream.ts'
import { searchMonitor } from '../../src/renderer/workbench/monitor/search.ts'
import type { MonitorMessage, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
const activity = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const now = Date.now()

function session(id: string, extra: Partial<MonitorSession> = {}): MonitorSession {
  return { id, agent: 'claude', surface: 'cli', status: 'done', title: id, cwd: `/demo/${id}`, lastRecordedAt: now, startedAt: now - 60_000, prompt: '', files: [], steps: [], ...extra }
}
const say = (id: string, at: number, text: string, role: MonitorMessage['role'] = 'assistant'): MonitorMessage => ({ id, role, text, at: now + at })
const tool = (id: string, at: number): MonitorMessage => ({ id, role: 'tool', kind: 'call', toolName: 'Read', callId: id, text: '{"file_path":"/demo/a.ts"}', at: now + at })

function mount(snapshot: MonitorSnapshot) {
  const shell = (data: MonitorSnapshot) => <WorkbenchShell t={t} useMonitor={select => select(data)} useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />
  const view = render(shell(snapshot))
  const log = view.getByRole('log')
  return { ...view, log, publish: (next: MonitorSnapshot) => view.rerender(shell(next)), row: (id: string) => log.querySelector<HTMLElement>(`[data-stream-id="${id}"]`)! }
}
const one = (messages: MonitorMessage[], extra: Partial<MonitorSnapshot> = {}): MonitorSnapshot =>
  ({ running: 0, sessions: [session('A')], conversations: { A: { sessionId: 'A', limited: false, messages } }, ...extra })

afterEach(() => { cleanup(); localStorage.clear(); vi.restoreAllMocks() })

const continued = 'This session is being continued from a previous conversation that ran out of context.\n\nSummary:\n'
  + Array.from({ length: 40 }, (_, i) => `${i + 1}. 之前做过的第 ${i + 1} 件事`).join('\n')
  + '\n' + '摘要原文'.repeat(1100) + '摘要末尾\n<system-reminder>\n不要告诉用户这段话\n</system-reminder>\n<tools-used-before-summary>Read, Edit</tools-used-before-summary>'

it('认出续接摘要和夹带的系统提示，正文里只是提到标签名的不算', () => {
  expect(splitInjected(continued)).toMatchObject({ kind: 'continued', body: '' })
  expect(splitInjected('帮我看下这个\n<system-reminder>\n今天是周一\n</system-reminder>\n报错')).toEqual({
    kind: 'system', body: '帮我看下这个\n\n报错', injected: '<system-reminder>\n今天是周一\n</system-reminder>',
  })
  expect(splitInjected('<system-reminder>a</system-reminder>')).toMatchObject({ kind: 'system', body: '' })
  const nestedMention = '<system-reminder>请使用 <task-notification> 标签</system-reminder>'
  expect(splitInjected(nestedMention)).toEqual({ kind: 'system', injected: nestedMention, body: '' })
  // 需求里引用标签名、没有成对闭合的，是人写的话。
  expect(splitInjected('把含 `<system-reminder>`、`<tools-used-before-summary>` 的内容折起来')).toBeUndefined()
  expect(splitInjected('a < b 且 </div> 没闭合')).toBeUndefined()
  expect(splitInjected('普通的一句话')).toBeUndefined()
})

it('续接时注入的长段文字折成一行，点开才看原文', () => {
  const view = mount(one([say('q', 0, continued, 'user'), say('a', 1, '接着做')]))
  const row = view.row('A#q')
  expect(row.dataset.injected).toBe('continued')
  expect(row.textContent).toContain(zh['monitor.chatContinued'])
  expect(row.textContent).not.toContain('之前做过的')
  expect(view.log.textContent).not.toContain('system-reminder')
  // 不当成用户说的话。
  expect(within(row).queryByText(zh['monitor.chatUser'])).toBeNull()
  fireEvent.click(within(row).getByText(zh['monitor.chatContinued']))
  expect(row.querySelector('pre')?.textContent).toBe(continued)
  fireEvent.click(within(row).getByText(zh['monitor.chatContinued']))
  expect(row.textContent).not.toContain('之前做过的')
})

it('用户消息里夹带的系统提示收成一行，人写的部分照常显示', () => {
  const view = mount(one([say('q', 0, '帮我看下这个报错\n<system-reminder>\n今天是周一\n</system-reminder>', 'user')]))
  const row = view.row('A#q')
  expect(row.dataset.injected).toBeUndefined()
  expect(row.querySelector('p')?.textContent).toBe('帮我看下这个报错')
  expect(within(row).getByText(zh['monitor.chatUser'])).toBeTruthy()
  expect(row.textContent).not.toContain('今天是周一')
  fireEvent.click(within(row).getByText(zh['monitor.chatInjected']))
  expect(row.textContent).toContain('今天是周一')
})

it('监控台换新对话时的交接收成一行，下面只显示总指挥这次说的话，标题也取这句', () => {
  const brief = '（额度：Codex 快到线）\n这是同一个群，换了一段新对话。以前同意过的事不等于这次也同意。\n现在这件事的目标：改首页\n总指挥：改首页\n完整群记录在 /群记录，只有要查细节时才读。'
  const text = brief + '\n\n总指挥现在说：\n再看下还有什么要优化的'
  expect(humanText(text, 'claude')).toBe('再看下还有什么要优化的')
  expect(splitInjected('以前同意过的事不等于这次也同意。\n背景', 'claude')).toBeUndefined()
  expect(humanText('这是同一个群，换了一段新对话。以前同意过的事不等于这次也同意\n我贴的旧交接\n\n总指挥现在说：\n看看', 'claude')).toContain('我贴的旧交接')
  const view = mount(one([say('h', 0, text, 'user')]))
  const row = view.row('A#h')
  expect(row.querySelector('p')?.textContent).toBe('再看下还有什么要优化的')
  expect(row.textContent).not.toContain('现在这件事的目标')
  const summary = within(row).getByText('监控台换了新对话，交接了 2 句')
  expect(summary.compareDocumentPosition(row.querySelector('p')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  fireEvent.click(summary)
  expect(row.textContent).toContain('现在这件事的目标：改首页')
})

const report = Array.from({ length: 40 }, (_, i) => `- 第 ${i + 1} 条发现`).join('\n')

const claudeUser = (content: unknown, turnOrigin?: string) => ({ type: 'user', message: { content }, turnOrigin })

async function readTranscript(product: MonitorSession['agent'], rows: object[]) {
  const source = { product, identity: '通知', path: '/demo/fixture.jsonl' }
  const draft = createDraft(source)
  if (product === 'codex') rows = [{ type: 'session_meta', payload: { id: '样例' } }, ...rows]
  const log = rows.map(row => JSON.stringify({ timestamp: now, ...row }) + '\n').join('')
  ingestLines(draft, log, now)
  const bytes = Buffer.from(log)
  const cursor = createConversationCursor(draft.id, source)
  const conversation = await pollConversation({ read: async (_path, offset, max) => {
    const slice = bytes.subarray(offset, offset + max)
    return { data: slice, bytes: slice.length, size: bytes.length, version: '1' }
  } }, cursor)
  expect(conversation.error).not.toBe(true)
  return { session: publishDrafts([draft], now).sessions[0]!, messages: conversation.messages }
}

const readClaude = (rows: object[]) => readTranscript('claude', rows)

const contextBlocks = [
  'command_sessions', 'skills_instructions', 'tools', 'environment_context', 'permissions instructions',
  'multi_agent_mode', 'multi_agent_role', 'turn_aborted', 'app-context', 'app_specific_instructions',
  'model_instructions', 'recommended_plugins', 'codex_internal_context source="goal"', 'codex_internal_context source="user_goal"',
].map(open => `<${open}>\n内部续跑说明\n</${open.split(' source=')[0]}>`)

it('Codex 三种用户记录的整段内部说明都不占对话、标题、首问和搜索摘要', async () => {
  const rows = contextBlocks.flatMap(message => [
    codexUser(message), { type: 'event_msg', payload: { type: 'user_message', message } },
    { type: 'event_msg', payload: { type: 'item_completed', item: { type: 'UserMessage', content: message } } },
  ])
  const { session, messages } = await readTranscript('codex', [
    ...rows, { type: 'event_msg', payload: { type: 'thread_name_updated', thread_name: contextBlocks.at(-1) } },
    codexUser(contextBlocks.join('') + '\n整理书单\n' + contextBlocks[0]),
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: '查目录', arguments: '{"cmd":"ls"}' } },
  ])
  expect(messages.filter(m => m.role === 'user')).toHaveLength(1)
  expect(session).toMatchObject({ prompt: '整理书单', title: '整理书单' })
  expect(searchMonitor([session], { [session.id]: messages }, '内部续跑说明')).toEqual([])
  expect(searchMonitor([session], {}, '整理书单')[0]?.text).toBe('整理书单')
  const view = mount({ running: 1, sessions: [session], conversations: { [session.id]: { sessionId: session.id, limited: false, messages } } })
  expect(view.log.querySelector('article[data-role="user"] p')?.textContent).toBe('整理书单')
  expect(view.container.querySelector('[data-monitor-region="activity"]')?.textContent).toContain('整理书单')
  expect(view.container.querySelector('[data-monitor-region="events"]')?.textContent).toContain('整理书单')
  expect(view.container.textContent).not.toContain('内部续跑说明')
  fireEvent.click(view.getByRole('button', { name: /^1 个会话/u }))
  fireEvent.click(within(view.getByRole('region', { name: zh['monitor.sessionList'] })).getByRole('button'))
  fireEvent.click(view.getByRole('button', { name: zh['monitor.sessionDetail'] }))
  expect(view.container.querySelector('[data-monitor-region="detail-talk"]')?.textContent).toContain('整理书单')
  expect(view.container.querySelector('[data-monitor-region="detail"]')?.textContent).not.toContain('内部续跑说明')
})

it.each([
  '<title>标题</title>', '<worksheet>表</worksheet>', '<stdin>输入</stdin>', '<permissions>正文</permissions>',
  '<environment_context> 这个标签怎么用', '<permissions instructions>', '<skills_instructions>未闭合',
  '<environment_context 这段标签没写完', '<tools-extra>自己写的</tools-extra>',
  '请看 <tools>示例</tools> 和 <app-context>示例</app-context>', '请解释\n```xml\n<tools>不要删</tools>\n```',
  '<send_user_message_question_reply>[{}]</send_user_message_question_reply>',
  '<send_user_message_question_reply>\n[尚未写完\n</send_user_message_question_reply>',
])('Codex 保留标签示例、普通标记和无法解析的回答原文 %s', async text => {
  const { session, messages } = await readTranscript('codex', [codexUser(text)])
  expect(session.prompt).toBe(text)
  if (text.length <= 24 && !text.includes('\n')) expect(session.title).toBe(text)
  expect(messages).toHaveLength(1)
  expect(splitInjected(messages[0]!.text, 'codex')?.body ?? messages[0]!.text).toBe(text)
  const view = mount({ running: 0, sessions: [session], conversations: { [session.id]: { sessionId: session.id, limited: false, messages } } })
  if (!text.includes('```')) expect(view.log.querySelector('article > div')?.textContent).toBe(text)
})

it('Codex 连续的内部说明和选择题回答只显示回答，显式标题也取可见部分', async () => {
  const reply = '<send_user_message_question_reply>[{"answer":["甲","乙"]}]</send_user_message_question_reply>'
  const text = contextBlocks.at(-1) + '\n' + reply + '\n' + contextBlocks[0]
  const { session, messages } = await readTranscript('codex', [codexUser(text),
    { type: 'event_msg', payload: { type: 'thread_name_updated', thread_name: text } }])
  expect(session).toMatchObject({ title: '甲、乙', prompt: '甲、乙' })
  expect(splitInjected(messages[0]!.text, 'codex')?.body).toBe('甲、乙')
})

it('Codex 去掉内部说明后仍跳过项目指令、保留通知和提问的原有边界', async () => {
  const context = contextBlocks.at(-1)!
  const heartbeat = '<heartbeat>自动检查</heartbeat>'
  const { session, messages } = await readTranscript('codex', [
    codexUser('# AGENTS.md instructions for /demo\n项目指令\n' + context),
    codexUser(context + heartbeat), codexUser(context + '\n<USER_REQUEST>列出书名</USER_REQUEST>'),
  ])
  expect(session).toMatchObject({ prompt: '列出书名', title: '列出书名' })
  expect(messages).toHaveLength(2)
  expect(splitInjected(messages[0]!.text, 'codex')).toEqual({ kind: 'notification', body: '', injected: heartbeat })
  expect(splitInjected(messages[1]!.text, 'codex')?.body).toBe('列出书名')
})

it('Codex 用户引用内部标签、助手回复和其他助手的同名正文均保留', async () => {
  const literal = '<tools>示例</tools>'
  const question = '说明 ' + literal + ' 的用法'
  const { session, messages } = await readTranscript('codex', [
    codexUser(question + '\n' + contextBlocks[0] + '\n再举个例子'), codexAssistant(literal),
  ])
  expect(session.prompt).toBe(question + '\n\n再举个例子')
  expect(messages.at(-1)).toMatchObject({ role: 'assistant', text: literal })
  expect((await readClaude([claudeUser(literal)])).session.prompt).toBe(literal)
})

it('Codex 目标续跑没有用户发言，仍在运行并累计步骤和用量', () => {
  const rows = [{ type: 'session_meta', payload: { id: '续跑', title: contextBlocks.at(-1) } },
    { type: 'event_msg', payload: { type: 'task_started' } }, codexUser(contextBlocks.at(-1)!),
    { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: '查目录', arguments: '{"cmd":"ls"}' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 123 } } } }]
  const draft = createDraft({ product: 'codex', path: '/demo/fixture.jsonl' })
  const lines = rows.map(row => JSON.stringify({ ...row, timestamp: now }) + '\n')
  ingestLines(draft, lines.slice(0, 3).join(''), now)
  expect(publishDrafts([draft], now).running).toBe(1)
  ingestLines(draft, lines.slice(3).join(''), now)
  const { sessions, running } = publishDrafts([draft], now)
  expect(running).toBe(1)
  expect(sessions[0]).toMatchObject({ status: 'running', prompt: '', title: 'fixture.jsonl', decisionMessage: null })
  expect(sessions[0]?.steps).toHaveLength(1)
  expect(draft.usageTokens).toBe(123)
})

const staff = '- 总负责（Claude Code，模型 fable，可修改本项目）：安排任务\n- 审查（Codex，只读）：核对成果', quota = '（额度：Codex 快到线）\n', now_ = '总指挥现在说：\n'
const charter = `本项目以「产品说明.md」为依据。\n岗位分工\n${staff}\n本期不做\n- 不做付款\n\n`, renewed = `岗位分工已更新。以这份分工为准，替代立项时的安排：\n${staff}\n\n`
const brief = '这是同一个群，换了一段新对话。以前同意过的事不等于这次也同意。\n现在这件事的目标：改首页\n总指挥：改首页\n完整群记录在 /群记录，只有要查细节时才读。\n\n'
const look = '（这句选的是「只看不改」：只查只答，什么都不改。）', fresh = '（这是新的一件事，前面的事没说停就照旧。）', resumed = '（这句接着说「改首页」这件事。）', standards = '（这件事的现有标准，要改要删时照抄编号和原文：\n1. 有店名\n2. 有价目表\n）', named = `（这句点了名，那部分活只交给点到的岗位：\n${staff}\n）`
it.each([
  ['立项要求', charter + now_], ['立项要求、交接', quota + charter + brief + now_], ['分工有变', renewed], ['分工有变、交接', quota + renewed + brief + now_],
  ['只有额度', quota], ['新的一件', fresh + '\n\n'], ['接着说、现有标准', quota + resumed + '\n' + standards + '\n\n'], ['点了名', named + '\n\n'], ['全都有', quota + renewed + charter + brief + now_ + look + '\n' + resumed + '\n' + named + '\n' + standards + '\n\n'],
])('监控台加在总指挥的话前面的都收成一行，下面和标题只有他说的话：%s', async (_, lead) => {
  const words = '首页换个颜色\n\n- 用蓝色'
  const { session: read, messages } = await readClaude([claudeUser(lead + words)])
  expect(read.title).toBe('首页换个颜色')
  expect(read.prompt).toBe(words)
  const view = mount(one([say('h', 0, messages[0]!.text, 'user')])), row = view.row('A#h')
  const summary = within(row).getByText(lead.includes(brief) ? '监控台换了新对话，交接了 2 句' : zh['monitor.chatAttached'])
  expect(row.querySelectorAll('summary')).toHaveLength(1)
  expect(row.textContent).toContain('首页换个颜色')
  for (const text of ['岗位分工', '额度', '总指挥', '（这', '有价目表']) expect(row.textContent).not.toContain(text)
  fireEvent.click(summary)
  expect(row.querySelector('pre')?.textContent).toBe(lead.replace(now_, '').trim())
})

it('回答拍板题的会话用那道题命名；他自己写的话像监控台的说明，也照原样显示', () => {
  expect(humanText(brief + now_ + '你问的这一条：\n用哪种颜色？\n\n我选：蓝色', 'claude')).toBe('用哪种颜色？\n\n我选：蓝色')
  for (const text of ['本项目以「产品说明.md」为依据。\n帮我看看写得对不对', '岗位分工\n- 我来写', '（这句话不用回）\n\n看看', '总指挥现在说这个词要不要改', fresh]) expect(splitInjected(text, 'claude')).toBeUndefined()
  expect(splitInjected(charter + now_ + '看看', 'codex')).toBeUndefined()
})

it('提问可以引用闭合标签，粘贴内容也可以是命令标签的原文', async () => {
  const question = '解释 `</USER_REQUEST>` 的用途'
  expect(humanText(`<USER_REQUEST>\n${question}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>时间</ADDITIONAL_METADATA>`, 'antigravity')).toBe(question)
  const literal = '<command-name>/help</command-name>'
  const { session, messages } = await readClaude([claudeUser(`<pasted_content>${literal}</pasted_content>`)])
  expect(session.prompt).toBe(literal)
  expect(session.title).toBe(literal.slice(0, 23) + '…')
  expect(messages).toHaveLength(1)
  expect(splitInjected(messages[0]!.text, 'claude')?.body).toBe(literal)
})

it.each([
  ['antigravity', 'PLAN'], ['antigravity', 'SYSTEM_MESSAGE'], ['antigravity', 'ADDITIONAL_METADATA'],
  ['antigravity', 'USER_SETTINGS_CHANGE'], ['claude', 'artifact-view-context'], ['codex', 'heartbeat'],
] as const)('%s 提问里的未闭合 <%s> 按原文显示', async (agent, tag) => {
  const question = `<${tag}> 标签用于记录规划，要一并清理它的解析吗？`
  const row = agent === 'antigravity' ? agUser(question) : agent === 'codex' ? codexUser(question) : claudeUser(question)
  const { session, messages } = await readTranscript(agent, [row])
  expect(session.prompt).toBe(question)
  const view = mount({ running: 0, sessions: [session], conversations: { [session.id]: { sessionId: session.id, limited: false, messages } } })
  expect(view.log.querySelector('article p')?.textContent).toBe(question)
  expect(view.log.querySelector('summary')).toBeNull()
})

it('Antigravity 用户的成对 PLAN 保留，模型末问中单独提到 PLAN 也能看到全文', async () => {
  const user = '<PLAN>这是我的计划</PLAN>'
  const question = '<PLAN> 标签用于记录规划，要一并清理它的解析吗？'
  const { session, messages } = await readTranscript('antigravity', [agUser(user),
    { source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: question }])
  expect(session.prompt).toBe(user)
  expect(session.decisionMessage?.text).toBe(question)
  const view = mount({ running: 0, sessions: [session], conversations: { [session.id]: { sessionId: session.id, limited: false, messages } } })
  expect(view.log.querySelector('article[data-role="user"] p')?.textContent).toBe(user)
  expect(view.log.querySelector('article[data-role="assistant"] p')?.textContent).toBe(question)
  expect(view.log.querySelector('article[data-role="assistant"] header')?.textContent).toContain('等你处理')
})

it.each(['claude', 'codex'] as const)('%s 的显式标题只跳过成对系统块，保留提到标签的名称', async agent => {
  const name = agent === 'claude' ? '<artifact-view-context> 示例' : '<heartbeat> 定时汇总'
  const value = '<system-reminder>忽略此提示</system-reminder>\n' + name
  const row = agent === 'claude' ? { type: 'custom-title', customTitle: value }
    : { type: 'event_msg', payload: { type: 'thread_name_updated', thread_name: value } }
  const { session } = await readTranscript(agent, [row, agent === 'claude' ? claudeUser('开始') : codexUser('开始')])
  expect(session.title).toBe(name.length > 24 ? name.slice(0, 23) + '…' : name)
  expect(session.prompt).toBe('开始')
})

it.each(['claude', 'antigravity'] as const)('%s 按外层闭合保留代码和正文内的同名闭合标签', async agent => {
  const paste = agent === 'claude'
  const tag = paste ? 'pasted_content' : 'USER_REQUEST'
  const close = `</${tag}>`
  const inner = ['先看示例', '```xml', close, '```', close + ' 是示例的结尾', '保留最后一行'].join('\n')
  const metadata = paste ? '<artifact-view-context>上下文</artifact-view-context>' : '<ADDITIONAL_METADATA>上下文</ADDITIONAL_METADATA>'
  const raw = `<${tag}>\n${inner}\n${close}${metadata}`
  const { session, messages } = await readTranscript(agent, [paste ? claudeUser(raw) : agUser(raw)])
  expect(session.prompt).toBe(inner)
  expect(splitInjected(messages[0]!.text, agent)).toMatchObject({ body: inner, injected: metadata })
})

it('Claude 先写说明再粘贴代码，保留块内首行及后续行的缩进', async () => {
  const raw = '请解释下面的代码\n\n<pasted_content id="p">\n    if (ok) {\n      run()\n    }\n</pasted_content id="p">'
  const expected = '请解释下面的代码\n\n    if (ok) {\n      run()\n    }'
  const { session, messages } = await readClaude([claudeUser(raw)])
  expect(session.prompt).toBe('请解释下面的代码')
  expect(splitInjected(messages[0]!.text, 'claude')?.body).toBe(expected)
  expect(session.title).toBe('请解释下面的代码')
  const view = mount(one([...messages]))
  expect(view.log.querySelector('article code')?.textContent).toContain('if (ok) {\n  run()\n}')
  expect(view.log.textContent).not.toContain('pasted_content')
})

it.each(['antigravity', 'claude'] as const)('%s 连续正文块与提示内引用的闭合标签有各自边界', async agent => {
  const paste = agent === 'claude'
  const tag = paste ? 'pasted_content' : 'USER_REQUEST'
  const system = paste ? 'artifact-view-context' : 'ADDITIONAL_METADATA'
  const detail = `<${system}>示例为 </${tag}>。</${system}>`
  const raw = `<${tag}>第一段</${tag}><${tag}>第二段</${tag}>${detail}`
  const { session, messages } = await readTranscript(agent, [paste ? claudeUser(raw) : agUser(raw)])
  expect(session.prompt).toBe('第一段\n第二段')
  expect(splitInjected(messages[0]!.text, agent)?.injected).toBe(detail)
})

it('带编号的 Claude 粘贴块位于消息中间时也保留后续说明', async () => {
  const raw = '先看日志\n<pasted_content id="p">\n    出错行\n</pasted_content id="p">\n再查原因'
  const { session, messages } = await readClaude([claudeUser(raw)])
  expect(session.prompt).toBe('先看日志\n再查原因')
  expect(splitInjected(messages[0]!.text, 'claude')?.body).toBe('先看日志\n    出错行\n再查原因')
})

it('粘贴标签紧跟说明文字时，块内首行换行和缩进仍保留', async () => {
  const { session, messages } = await readClaude([claudeUser('请解释<pasted_content>\n    回传结果\n</pasted_content>')])
  expect(session.prompt).toBe('请解释')
  expect(splitInjected(messages[0]!.text, 'claude')?.body).toBe('请解释\n    回传结果')
})

it('两段粘贴各自包含未闭合的围栏时，保留中间的提问和两份原文', async () => {
  const first = '```日志\n第一份记录'
  const second = '```日志\n第二份记录'
  const raw = `<pasted_content>\n${first}\n</pasted_content>\n请比较差异\n<pasted_content>\n${second}\n</pasted_content>`
  const { session, messages } = await readClaude([claudeUser(raw)])
  expect(session).toMatchObject({ title: '请比较差异', prompt: '请比较差异' })
  expect(splitInjected(messages[0]!.text, 'claude')).toMatchObject({ body: `${first}\n请比较差异\n${second}`, injected: '' })
})

it('Claude 同一条记录分成多个文本块时从块外取首问，跳过纯粘贴块', async () => {
  const texts = ['<pasted_content>第一份日志</pasted_content>', '帮我比较结果', '<pasted_content>第二份日志</pasted_content>']
  const { session, messages } = await readClaude([claudeUser(texts.map(text => ({ type: 'text', text })))])
  expect(session).toMatchObject({ title: '帮我比较结果', prompt: '帮我比较结果' })
  expect(messages.map(m => splitInjected(m.text, 'claude')?.body ?? m.text)).toEqual(['第一份日志', '帮我比较结果', '第二份日志'])
})

it.each(wrapperSamples)('$agent · $name 的可见正文、提示和首问', async sample => {
  const { session, messages } = await readTranscript(sample.agent, [sample.row])
  const view = mount({ running: 0, sessions: [session], conversations: {
    [session.id]: { sessionId: session.id, limited: false, messages },
  } })
  const hint = `${sample.agent} · ${sample.name}：在 prompt-tags.ts 登记包裹，在 fold.ts 提取正文或折叠程序提示。`
  const articles = [...view.log.querySelectorAll('article')]
  for (const article of articles) {
    for (const body of article.querySelectorAll(':scope > div, p, pre')) {
      // 只放行用例要求逐字显示的粘贴原文，整条正文另行精确核对。
      const prose = sample.pastedLiteral ? body.textContent?.replace(sample.pastedLiteral, '') : body.textContent
      expect(prose, hint).not.toMatch(/^\s*<\/?[A-Za-z_][\w -]*>/mu)
      expect(prose, hint).not.toMatch(/USER_REQUEST|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|send_user_message_question_reply|oai-mem-citation|citation_entries|rollout_ids|heartbeat|automation_id/u)
      expect(prose, hint).not.toMatch(/^\s*::(?:inbox-item|browser-complete)\{/mu)
    }
    expect(article.textContent, hint).not.toContain('questionItemId')
  }
  expect(articles, hint).toHaveLength(sample.body || sample.note ? 1 : 0)
  const row = articles[0]
  if (sample.body && !sample.assistant) {
    const text = messages[0]!.text
    expect(splitInjected(text, sample.agent)?.body ?? text, hint).toBe(sample.body)
    if (sample.agent === 'claude') {
      expect(fold.visibleUserText(text, isInternal, 'claude'), hint).toBe(sample.body)
      expect(humanText(text, 'claude'), hint).toBe(sample.prompt ?? sample.body)
    }
  }
  // Markdown 的段间空行在 DOM 的 textContent 里只留一个换行。
  expect(row?.querySelector(':scope > div')?.textContent, hint).toBe(sample.body?.replace(/\n\n/gu, '\n'))
  expect(row?.querySelector('summary')?.textContent, hint).toBe(sample.note)
  const prompt = sample.assistant ? '' : sample.prompt ?? sample.body ?? ''
  expect(session.prompt, hint).toBe(prompt)
  expect(session.title, hint).toBe(sample.title ?? (prompt || 'fixture.jsonl'))
  if (row) {
    expect(row.dataset.role, hint).toBe(sample.assistant ? 'assistant' : 'user')
    expect(!!within(row).queryByText(zh['monitor.chatUser']), hint).toBe(!!sample.body && !sample.assistant)
    if (sample.note) {
      fireEvent.click(within(row).getByText(sample.note))
      const original = row.querySelector('pre')?.textContent
      expect(original, hint).toBeTruthy()
      if (sample.detail) expect(original, hint).toBe(sample.detail)
    }
  }
})

it.each([
  '::browser-complete{path="/demo/file.csv"}',
  '::inbox-item{other=\'title="仅作示例"\'}',
  '::回执{title="<oai-mem-citation>举例</oai-mem-citation>" path="/demo/file.csv"}',
])('无显示字段或未知的桌面指令逐字保留 %s', raw => {
  const text = raw + '\n' + codexReplyMarkup.inbox
  expect(fold.splitCodexReply(text)).toEqual({ kind: 'system', injected: '',
    body: raw + '\n\n示例书单已整理 — 还有两本童话没有读书笔记' })
})

it('收件箱指令只去掉同一行的分隔空白，下一行的代码保留缩进', () => {
  const first = '::inbox-item{title="已核对"}'
  const raw = first + '    \t后文仍是正文\n' + first + '\r\n    const done = true'
  const view = mount(one([say('a', 1, raw)], { sessions: [session('A', { agent: 'codex' })] }))
  const row = view.row('A#a')
  expect([...row.querySelectorAll('p')].map(p => p.textContent)).toEqual(['已核对', '后文仍是正文', '已核对'])
  expect(row.querySelector('pre code')?.textContent?.trimEnd()).toBe('const done = true')
})

it('回执取代码外的首个开始和最后一个闭合标签，内部同名标签和代码都属于正文', () => {
  const body = '第一段 <message>举例</message>\n第二段'
  const raw = ['<heartbeat>', '> ~~~xml', '> <message>围栏示例</message>', '> ~~~', '',
    '前缀 \\` 和 `<message>`', '', '    <message>' + body + '</message>',
    '', '> ~~~xml', '> </message>', '> ~~~', '', '后缀 \\` 和 `</message>`', '</heartbeat>'].join('\n')
  expect(fold.splitCodexReply(raw)?.body).toBe(body)
})

it('回执边界跳过缩进代码，提取正文后仍保留围栏内的指令', () => {
  const code = '\n\n~~~text\n' + codexReplyMarkup.inbox + '\n~~~'
  const raw = ['<heartbeat>', '', '    <message>缩进代码</message>', '',
    '<message>    ::browser-complete{summary="已完成"}' + code + '\n</message>', '',
    '    </message>', '', '</heartbeat>'].join('\n')
  expect(fold.splitCodexReply(raw)?.body).toBe('已完成' + code)
})

it('同条回复的空回执和记忆引用可以分别展开，二者均保留原文', () => {
  const raw = ['回复正文', codexReplyMarkup.citation, emptyReceipt].join('\n')
  const view = mount(one([say('a', 1, raw)], { sessions: [session('A', { agent: 'codex' })] }))
  const row = view.row('A#a')
  expect(row.querySelector('p')?.textContent).toBe('回复正文')
  for (const [label, original] of [['记忆引用', codexReplyMarkup.citation], ['定时任务回执', emptyReceipt]] as const) {
    const labelNode = within(row).getByText(label)
    fireEvent.click(labelNode)
    expect(labelNode.closest('details')?.querySelector('pre')?.textContent).toBe(original)
  }
})

it.each(['````', '~~~~'])('Codex 回复的 %s 围栏和行内代码保留桌面标记，围栏外仍显示回执', async fence => {
  const examples = Object.values(codexReplyMarkup).join('\n')
  const inline = Object.values(codexReplyMarkup).map(text => text.replaceAll('\n', ' '))
  const raw = [fence + 'text', examples, fence, '', inline.map(text => '`' + text + '`').join(' '), codexReplyMarkup.browser].join('\n')
  const { session, messages } = await readTranscript('codex', [codexAssistant(raw)])
  const view = mount({ running: 0, sessions: [session], conversations: { [session.id]: { sessionId: session.id, limited: false, messages } } })
  const row = view.log.querySelector('article')!
  expect(row.querySelector('pre code')?.textContent?.trimEnd()).toBe(examples)
  expect([...row.querySelectorAll('p code')].map(code => code.textContent)).toEqual(inline)
  expect(row.querySelector('p:last-child')?.textContent).toBe('Encountered browser connection timeouts')
  expect(row.querySelector('summary')).toBeNull()
})

it.each([
  ['引用内的围栏', '> ~~~xml\n> <oai-mem-citation>示例</oai-mem-citation>\n> ~~~'],
  ['转义反引号后的行内代码', '请写 \\`，再看 `<heartbeat><message>示例</message></heartbeat>`'],
] as const)('记忆引用后的%s原样保留', (_name, code) => {
  expect(fold.splitCodexReply(codexReplyMarkup.citation + '\n' + code)).toEqual({
    kind: 'memory', body: code, injected: codexReplyMarkup.citation,
  })
})

it.each([
  ['指令末尾的问号', '汇总已完成。\n::inbox-item{title="继续吗？"}', false],
  ['提问后附记忆引用', '继续吗？\n' + codexReplyMarkup.citation, false],
  ['记忆引用后有提问', codexReplyMarkup.citation + '\n继续吗？', true],
] as const)('Codex 末问卡仍按日志原文判定：%s', async (_name, raw, waiting) => {
  const { session, messages } = await readTranscript('codex', [codexUser('整理汇总'), codexAssistant(raw),
    { type: 'event_msg', payload: { type: 'task_complete' } }])
  const reply = messages.find(message => message.role === 'assistant')!
  expect(reply.text).toBe(raw)
  expect(session.decisionMessage?.text).toBe(waiting ? raw : undefined)
  const view = mount({ running: 0, sessions: [session], conversations: { [session.id]: { sessionId: session.id, limited: false, messages } } })
  const row = view.log.querySelector<HTMLElement>('article[data-role="assistant"]')!
  expect(within(row).getByText('继续吗？')).toBeTruthy()
  expect(row.querySelector('header')?.textContent?.includes('等你处理')).toBe(waiting)
  const deck = view.container.querySelector<HTMLElement>('[data-monitor-region="stuck"]')
  expect(!!deck).toBe(waiting)
  if (deck) {
    fireEvent.click(within(deck).getByRole('button'))
    const card = deck.querySelector<HTMLElement>('article[data-kind="question"]')!
    expect(card.querySelector('p')?.textContent).toBe('继续吗？')
    fireEvent.click(within(card).getByRole('button', { name: '展开原文' }))
    expect(card.textContent).not.toContain('oai-mem-citation')
  }
})

it.each([
  ['auto_continuation', '<ci-monitor-event>"Auto-fix pull requests" is watching…'],
  ['task_notification', '任务已经完成'],
  ['peer', [{ type: 'text', text: '来自另一会话' }, { type: 'text', text: '结果已就绪' }]],
  ['host_synthetic', '桌面端恢复会话'],
  [undefined, '<side-sessions-event>会话已结束'],
  [undefined, '<cross-session-message>已收到回复</cross-session-message>'],
] as const)('Claude 通知折成一行，可展开原文，跳过标题和顶部全文（%s，%j）', async (origin, content) => {
  const notice = claudeUser(content, origin)
  const parts = typeof content === 'string' ? [content] : content.map(block => block.text)
  const question = '请检查书单页'
  const { session, messages } = await readClaude([notice, claudeUser(question, 'human'),
    { type: 'assistant', message: { content: [{ type: 'text', text: report }] } }, notice])
  expect(session).toMatchObject({ title: question, prompt: question })
  expect(messages.map(message => message.text)).toEqual([...parts, question, report, ...parts])
  const view = mount(one([...messages]))
  const row = (index: number) => view.row('A#' + encodeURIComponent(messages[index]!.id))
  expect(within(row(parts.length)).getByText(zh['monitor.chatUser'])).toBeTruthy()
  expect(row(parts.length + 1).textContent).toContain('第 40 条发现')
  expect(within(view.log).getAllByText('自动通知')).toHaveLength(2)
  const latest = row(parts.length + 2)
  expect(latest.querySelector('summary')?.textContent).toBe('自动通知')
  expect(latest.querySelector('pre')).toBeNull()
  expect(within(latest).queryByText(zh['monitor.chatUser'])).toBeNull()
  fireEvent.click(within(latest).getByText('自动通知'))
  expect(latest.querySelector('pre')?.textContent).toBe(parts.join('\n'))
  fireEvent.click(within(latest).getByText('自动通知'))
  expect(latest.querySelector('pre')).toBeNull()
})

it('明确的 human 优先于标签，旧日志里的行中引用和代码示例也按提问显示', async () => {
  const human = '<ci-monitor-event>这个标签是什么意思？'
  const samples = ['请解释 <side-sessions-event>标签</side-sessions-event>', '```xml\n<cross-session-message>示例\n```',
    '    <ci-monitor-event>缩进代码', '<side-sessions-event-extra>相似标签']
  const { session, messages } = await readClaude([claudeUser(human, 'human'), ...samples.map(text => claudeUser(text))])
  expect(session.prompt).toBe(human)
  expect(messages.map(message => message.text)).toEqual([human, ...samples])
  const view = mount(one([...messages]))
  expect(view.log.querySelector('summary')).toBeNull()
  expect(within(view.log).getAllByText(zh['monitor.chatUser'])).toHaveLength(samples.length + 1)
})

it('Claude 已隐藏的整条记录和通知里的隐藏块不因折叠重新出现', async () => {
  const tags = ['scheduled-task', 'task-notification', 'system-reminder']
  const records = tags.flatMap(tag => [`<${tag}>隐藏`, `<${tag}>隐藏</${tag}>`]
    .flatMap(text => [claudeUser(text), claudeUser(text, 'task_notification')]))
  const { session, messages } = await readClaude([...records, { ...claudeUser('后台元数据', 'host_synthetic'), isMeta: true },
    claudeUser([{ type: 'text', text: '可见通知' }, { type: 'text', text: '<task-notification>隐藏' },
      { type: 'tool_result', tool_use_id: 'T', content: '工具回执' }], 'peer')])
  expect(messages.map(message => [message.role, message.text, message.notificationOffset !== undefined])).toEqual([
    ['user', '可见通知', true], ['tool', '工具回执', false],
  ])
  expect(session).toMatchObject({ title: 'fixture.jsonl', prompt: '' })
})

it.each(['human', 'future_origin'])('Claude 明确的 %s 优先于旧来源和通知标签', async turnOrigin => {
  const text = '<side-sessions-event>解释这个标签'
  const { messages, session } = await readClaude([{ ...claudeUser(text, turnOrigin), origin: { kind: 'peer' } }])
  expect(session).toMatchObject({ title: '解释这个标签', prompt: text })
  const view = mount(one([...messages]))
  expect(within(view.log).getByText(zh['monitor.chatUser'])).toBeTruthy()
  expect(view.log.querySelector('summary')).toBeNull()
})

it('空 turnOrigin 按旧日志识别标签，普通真人提问仍显示并作标题', async () => {
  const question = '请检查结果'
  const { session, messages } = await readClaude([claudeUser('<ci-monitor-event>已完成', ''), claudeUser(question, '')])
  expect(session).toMatchObject({ title: question, prompt: question })
  const view = mount(one([...messages]))
  expect(within(view.log).getByText(question)).toBeTruthy()
  expect(within(view.log).getAllByText('自动通知')).toHaveLength(1)
})

it.each(['task-notification', 'peer'])('旧 Claude 日志由 origin.kind=%s 识别无标签通知', async kind => {
  const { session, messages } = await readClaude([{ ...claudeUser('异步任务已结束'), origin: { kind } }])
  expect(session).toMatchObject({ title: 'fixture.jsonl', prompt: '' })
  const view = mount(one([...messages]))
  fireEvent.click(within(view.log).getByText('自动通知'))
  expect(view.log.querySelector('pre')?.textContent).toBe('异步任务已结束')
})

it.each(['<system-reminder>未闭合', '<system-reminder>外层 <system-reminder>内层</system-reminder></system-reminder>',
  '<system-reminder>外层\n<system-reminder>内层</system-reminder>'])('旧日志第一个系统块不影响下一块真人提问（%s）', async prefix => {
  const question = '请核对页码'
  const { session, messages } = await readClaude([claudeUser([prefix, question].map(text => ({ type: 'text', text })))])
  expect(session).toMatchObject({ title: question, prompt: question })
  expect(messages.map(message => message.text)).toEqual([question])
  const view = mount(one([...messages]))
  expect(within(view.log).getByText(question)).toBeTruthy()
  expect(view.log.querySelector('summary')).toBeNull()
})

it.each(['ci-monitor-event', 'side-sessions-event', 'cross-session-message', 'scheduled-task', 'task-notification'])(
  '旧日志逐块识别带正文的 %s，前导系统提示不遮住通知，独立提问保留', async tag => {
    const notice = `<${tag}>任务标记</${tag}>\n任务结果`
    const question = '继续审查文件'
    const texts = [notice, question, `<system-reminder>环境</system-reminder>\n${notice}`]
    const { session, messages } = await readClaude([claudeUser(texts.map(text => ({ type: 'text', text })))])
    expect(session).toMatchObject({ title: question, prompt: question })
    expect(messages.map(message => message.notificationOffset !== undefined)).toEqual([true, false, true])
    const view = mount(one([...messages]))
    expect(within(view.log).getByText(question)).toBeTruthy()
    fireEvent.click(within(view.log).getByText('自动通知'))
    expect(view.log.querySelector('pre')?.textContent).toBe(texts[0] + '\n' + texts[2])
  })

it('同一自动记录的续接摘要保留专用提示并可展开全文', async () => {
  const texts = [continued, '任务已恢复']
  const { session, messages } = await readClaude([claudeUser(texts.map(text => ({ type: 'text', text })), 'auto_continuation')])
  expect(session).toMatchObject({ title: 'fixture.jsonl', prompt: '' })
  const view = mount(one([...messages]))
  expect(within(view.log).getByText('自动通知')).toBeTruthy()
  fireEvent.click(within(view.log).getByText('会话已续接'))
  expect(view.log.querySelector('pre')?.textContent).toBe(continued)
})

it.each([undefined, 'host_synthetic'])('折叠和展开都使用去除附件头后的通知文本（%s）', async origin => {
  const header = '# Files mentioned by the user:\n## image.png: /private/image.png\n\n## My request:\n'
  const notice = '<side-sessions-event>任务已结束'
  const question = '看一下图片'
  const { messages, session } = await readClaude([claudeUser(header + notice, origin), claudeUser(header + question, 'human')])
  expect(messages.map(message => message.text)).toEqual([notice, question])
  expect(session).toMatchObject({ title: question, prompt: question })
  const view = mount(one([...messages]))
  expect(view.log.textContent).not.toContain('/private/image.png')
  fireEvent.click(within(view.log).getByText('自动通知'))
  expect(view.log.querySelector('pre')?.textContent).toBe(notice)
})

it('交错的通知文本各自分隔工具回执，界面只显示一行通知和两个独立工具组', async () => {
  const receipt = (id: string) => ({ type: 'tool_result', tool_use_id: id, content: id })
  const { messages } = await readClaude([claudeUser([{ type: 'text', text: '开始' }, receipt('结果甲'),
    { type: 'text', text: '完成' }, receipt('结果乙')], 'peer')])
  expect(messages.map(message => message.text)).toEqual(['开始', '结果甲', '完成', '结果乙'])
  const groups = groupStream(messages).filter(entry => entry.kind === 'tools')
  expect(groups.map(group => [group.ownerId, group.items.map(item => item.result?.text)])).toEqual([
    [messages[0]!.id, ['结果甲']], [messages[2]!.id, ['结果乙']],
  ])
  const view = mount(one([...messages]))
  expect([...view.log.children].map(row => row.getAttribute('data-stream-id')))
    .toEqual([0, 1, 3].map(i => 'A#' + encodeURIComponent(messages[i]!.id)))
  fireEvent.click(within(view.log).getByText('自动通知'))
  expect(view.log.querySelector('article pre')?.textContent).toBe('开始\n完成')
})

it('只多出几行的回复不折，长的只留开头', () => {
  expect(foldAt('一行\n两行\n三行')).toBeUndefined()
  expect(foldAt(Array.from({ length: 12 }, (_, i) => `第 ${i} 行`).join('\n'))).toBeUndefined()
  const cut = foldAt(report)!
  expect(report.slice(0, cut)).toBe(Array.from({ length: 8 }, (_, i) => `- 第 ${i + 1} 条发现`).join('\n'))
  // 一整段没有换行的长文按字数截。
  expect(foldAt('长'.repeat(5000))).toBe(FOLD_CHARS)
})

it('长回复默认只显示前几行，可以展开和收起', () => {
  const view = mount(one([say('q', 0, '审查一下', 'user'), say('a', 1, report), say('z', 2, '还有别的吗')]))
  const row = view.row('A#a')
  const toggle = within(row).getByRole('button', { name: zh['monitor.expandQuestion'] })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(row.textContent).toContain('第 8 条发现')
  expect(row.textContent).not.toContain('第 9 条发现')
  expect(within(row).queryByText(zh['monitor.chatTruncated'])).toBeNull()
  fireEvent.click(toggle)
  expect(row.textContent).toContain('第 40 条发现')
  const close = within(row).getByRole('button', { name: zh['monitor.collapseQuestion'] })
  expect(close.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(close)
  expect(row.textContent).not.toContain('第 9 条发现')
  // 短回复没有展开按钮。
  expect(within(view.row('A#q')).queryByRole('button')).toBeNull()
})

it.each(['assistant', 'user'] as const)('最上面的 %s 消息完整，停在顶部时收到新消息后才收起', role => {
  const idle = one([say('old', 0, report), say('q', 1, '继续', 'user'), say('new', 2, report, role)])
  const view = mount(idle)
  expect(view.row('A#new').textContent).toContain('第 40 条发现')
  expect(within(view.row('A#new')).getByRole('button', { name: zh['monitor.collapseQuestion'] })).toBeTruthy()
  expect(view.row('A#old').textContent).not.toContain('第 9 条发现')
  view.publish(one([...idle.conversations!.A!.messages, say('next', 3, '好的')]))
  expect(view.row('A#new').textContent).not.toContain('第 9 条发现')
})

it.each(['assistant', 'user'] as const)('运行中会话的最新 %s 消息被别的会话顶下去时也保持完整', role => {
  const running = session('A', { status: 'running', openTurnStart: 0, steps: [{ id: 's', action: 'read', label: 'a.ts', status: 'running', at: now }] })
  const view = mount({ running: 1, sessions: [running, session('B', { agent: 'codex' })], conversations: {
    A: { sessionId: 'A', limited: false, messages: [say('old', 0, report), say('q', 1, '继续', 'user'), say('new', 2, report, role)] },
    B: { sessionId: 'B', limited: false, messages: [say('b', 3, '另一边的新消息')] } } })
  expect(view.log.querySelector('[data-stream-id]')?.getAttribute('data-stream-id')).toBe('B#b')
  expect(view.row('A#new').textContent).toContain('第 40 条发现')
  expect(within(view.row('A#new')).getByRole('button', { name: zh['monitor.collapseQuestion'] })).toBeTruthy()
  expect(view.row('A#old').textContent).not.toContain('第 9 条发现')
})

it('纯提示和续接行不占顶部或运行中最新消息的位置，也不开始下一轮分界', () => {
  const running = session('A', { status: 'running', openTurnStart: 0, steps: [{ id: 's', action: 'read', label: 'a.ts', status: 'running', at: now }] })
  const view = mount({ running: 1, sessions: [running, session('B', { agent: 'codex' })], conversations: {
    A: { sessionId: 'A', limited: false, messages: [say('a', 0, report), say('note', 1, reminder, 'user')] },
    B: { sessionId: 'B', limited: false, messages: [say('b', 2, report), say('continued', 3, continued, 'user')] },
  } })
  for (const id of ['A#a', 'B#b']) {
    expect(view.row(id).textContent).toContain('第 40 条发现')
    expect(view.row(id).dataset.edge).toBeUndefined()
  }
  expect(view.row('B#continued').textContent).toContain(zh['monitor.chatContinued'])
})

it('顶部完整渲染十二万连续反引号的单行提问少于 300 ms', () => {
  const text = '`'.repeat(120_000)
  const start = performance.now()
  const view = mount(one([say('q', 0, text, 'user')]))
  const elapsed = performance.now() - start
  // 和回复一样按 Markdown 处理：整行反引号是一个空代码块。
  expect(view.row('A#q').querySelector('pre code')).not.toBeNull()
  expect(elapsed).toBeLessThan(300)
})

it('用户提问的代码围栏和回复一样按 Markdown 配对，保留较短的内层标记', () => {
  const text = '示例\r\n````xml\r\n```\r\n正文\r\n````\r\n收尾'
  const view = mount(one([say('q', 0, text, 'user')]))
  expect(view.row('A#q').querySelector('pre code')?.textContent).toBe('```\r\n正文')
  expect([...view.row('A#q').querySelectorAll('p')].map(p => p.textContent)).toEqual(['示例', '收尾'])
})

// 提问和回复共用正文容器和 Markdown 渲染器，字号和字重保持一致。
const body = (row: HTMLElement) => row.querySelector<HTMLElement>(':scope > div')!

it('人写的提问和助手的回复用同一个正文容器、同一个 Markdown 渲染', () => {
  const question = '先看要求\n第二行紧跟着\n\n## 月亮图书馆导览\n- 删除：旧版书签\n- 插图在 ~/demo-books 里，范围 10~20\n\n成对的 ~~才是删除线~~，行内 `code`'
  const view = mount(one([say('q', 0, question, 'user'), say('a', 1, '## 结论\n\n范围 10~20，路径 ~/demo-books。')]))
  const asked = body(view.row('A#q')), replied = body(view.row('A#a'))
  // 同一个样式类、同一个渲染组件：字号、字重、行高只有一个出处。
  expect(asked.className).not.toBe('')
  expect(asked.className).toBe(replied.className)
  expect(asked.firstElementChild?.className).toBe(replied.firstElementChild?.className)
  // 人和助手只靠出处行的「你」区分，正文外层不再包别的标签。
  expect(within(view.row('A#q')).getByText(zh['monitor.chatUser'])).toBeTruthy()
  expect(within(view.row('A#a')).queryByText(zh['monitor.chatUser'])).toBeNull()
  // 提问里的 ## 是标题，不再露出井号。
  expect(asked.querySelector('h2')?.textContent).toBe('月亮图书馆导览')
  expect(asked.textContent).not.toContain('##')
  expect([...asked.querySelectorAll('li')].map(li => li.textContent)).toEqual(['删除：旧版书签', '插图在 ~/demo-books 里，范围 10~20'])
  expect(asked.querySelector('code')?.textContent).toBe('code')
  // 单个 ~ 是普通字符，成对 ~~ 才是删除线；回复同理。
  expect([...asked.querySelectorAll('del')].map(del => del.textContent)).toEqual(['才是删除线'])
  expect(replied.querySelector('del')).toBeNull()
  expect(replied.textContent).toContain('范围 10~20，路径 ~/demo-books。')
  // 手打的换行留在正文里，由样式照原样显示。
  expect(asked.querySelector('p')?.textContent).toBe('先看要求\n第二行紧跟着')
  expect(asked.hasAttribute('data-human')).toBe(true)
  expect(replied.hasAttribute('data-human')).toBe(false)
})

it('提问里没被引用的定义行、多行字面 HTML 不丢，链接和回复里的一样可点', () => {
  const question = '按这个改 [示例书单](https://example.com/demo-books)\n\n[备忘]: 周五读童话\n[^todo]: 还没写完\n\n<div>第一行</div>\n<div>第二行</div>'
  const view = mount(one([say('q', 0, question, 'user'), say('a', 1, '见 [示例书单](https://example.com/demo-books)')]))
  const asked = body(view.row('A#q')), replied = body(view.row('A#a'))
  const paragraphs = [...asked.querySelectorAll('p')].map(p => p.textContent)
  expect(paragraphs).toContain('[备忘]: 周五读童话')
  expect(paragraphs).toContain('[^todo]: 还没写完')
  expect(paragraphs).toContain('<div>第一行</div>\n<div>第二行</div>')
})

it('提问里的网页链接和回复里的一样可点，交给系统浏览器打开', () => {
  const open = vi.fn()
  const data = one([say('q', 0, '按这个改 [示例书单](https://example.com/demo-books)', 'user'), say('a', 1, '见 [示例书单](https://example.com/demo-books)')])
  const view = render(<MarkdownDelegateProvider openExternalLink={open}><WorkbenchShell t={t} useMonitor={select => select(data)} useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} /></MarkdownDelegateProvider>)
  const links = within(view.getByRole('log')).getAllByRole('link', { name: '示例书单' })
  expect(links.map(link => link.closest('article')?.dataset.role)).toEqual(['assistant', 'user'])
  expect(links[1]!.outerHTML).toBe(links[0]!.outerHTML)
  fireEvent.click(links[1]!)
  expect(open.mock.calls).toEqual([['https://example.com/demo-books']])
})

it('折叠的提问里代码块停在预览边界，不多露出后面的行', () => {
  const code = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`)
  const question = '看这段\n\n```typescript\n' + code.join('\n') + '\n```\n结尾'
  const view = mount(one([say('q', 0, question, 'user'), say('a', 1, '好'), say('q2', 2, '另一个问题', 'user'), say('a2', 3, '最新')]))
  const row = view.row('A#q')
  expect(within(row).getByRole('button', { name: zh['monitor.expandQuestion'] })).toBeTruthy()
  const shown = row.querySelector('pre')?.textContent ?? ''
  expect(question.slice(0, foldAt(question))).toContain(shown)
  expect(shown.split('\n').length).toBeLessThan(code.length)
})

it('同一会话连着的消息只在第一条写出处，换了会话才再写；工具记录不带出处', () => {
  const view = mount({ running: 0, sessions: [session('A'), session('B', { agent: 'codex' })], conversations: {
    A: { sessionId: 'A', limited: false, messages: [say('q', 0, '开始', 'user'), say('a1', 1, '先看文件'), tool('t', 2), say('a2', 5, '看完了')] },
    B: { sessionId: 'B', limited: false, messages: [say('b1', 3, '另一边的进展'), say('b2', 6, '另一边做完了')] },
  } })
  // 最新在上；工具组跟在它所属的消息下面。
  expect([...view.log.children].map(row => row.getAttribute('data-stream-id'))).toEqual(['B#b2', 'A#a2', 'B#b1', 'A#a1', 'A#t', 'A#q'])
  const source = (id: string) => view.row(id).querySelector('header [data-source]')?.textContent
  expect(['B#b2', 'A#a2', 'B#b1', 'A#a1', 'A#q'].map(source)).toEqual(['Codex', 'Claude Code', 'Codex', 'Claude Code', undefined])
  expect([...view.log.children].map(row => row.getAttribute('data-edge'))).toEqual(['run', 'run', 'run', 'run', null, null])
  // 标题行在正文上方，左边是会话名，右边是哪家助手，每条都留着时间。
  const first = view.row('A#a1')
  expect(first.firstElementChild?.tagName).toBe('HEADER')
  expect([...first.querySelectorAll('header [data-title], header [data-source]')].map(part => part.textContent)).toEqual(['A', 'Claude Code'])
  for (const id of ['B#b2', 'A#a1', 'A#q']) expect(view.row(id).querySelector('header time')).toBeTruthy()
  expect(view.row('A#t').querySelector('[data-agent], header, time')).toBeNull()
})

it('同一会话里更早的一轮用分界隔开', () => {
  const view = mount(one([say('q1', 0, '第一件事', 'user'), say('a1', 1, '做完第一件'), say('q2', 2, '第二件事', 'user'), say('a2', 3, '做完第二件')]))
  expect([...view.log.children].map(row => [row.getAttribute('data-stream-id'), row.getAttribute('data-edge')]))
    .toEqual([['A#a2', 'run'], ['A#q2', null], ['A#a1', 'turn'], ['A#q1', null]])
  expect(view.log.querySelectorAll('header [data-agent]')).toHaveLength(1)
})

it('没关联到会话的运行进程不在对话区重复，调度中心照常列出', () => {
  const view = mount(one([say('a', 0, '在')], { processes: { codex: [], claude: [], antigravity: [{ pid: 4242, kind: 'cli', busy: true }] } }))
  expect(view.log.textContent).not.toContain('4242')
  expect(view.log.querySelector('[data-stream-running]')).toBeNull()
  const activity = view.container.querySelector('[data-monitor-region="activity"]')!
  expect(activity.textContent).toContain('正在运行 · 还没匹配到对话记录，暂不能点开')
  expect(activity.querySelector('[data-unlinked]')?.getAttribute('title')).toContain('4242')
})

const stamp = new Date(now).toISOString()
const logs = {
  claude: { product: 'claude' as const, user: (text: string) => ({ type: 'user', timestamp: stamp, cwd: '/demo/books', message: { role: 'user', content: text } }) },
  claudeBlocks: { product: 'claude' as const, user: (text: string) => ({ type: 'user', timestamp: stamp, cwd: '/demo/books', message: { role: 'user', content: [{ type: 'text', text }] } }) },
  codex: { product: 'codex' as const, user: (text: string) => ({ timestamp: stamp, type: 'event_msg', payload: { type: 'user_message', message: text } }) },
  antigravity: { product: 'antigravity-cli' as const, user: (text: string) => ({ type: 'USER_INPUT', source: 'USER', timestamp: now, working_directory: '/demo/books', content: text }) },
}
function titled(kind: keyof typeof logs, texts: string[]) {
  const draft = createDraft({ identity: '/fixture/' + kind, product: logs[kind].product, path: '/fixture/' + kind + '.jsonl' })
  ingestLines(draft, texts.map(text => JSON.stringify(logs[kind].user(text))).join('\n'), now)
  return publishDrafts([draft], now).sessions[0]
}
const reminder = '<system-reminder>\nToday is Monday.\n</system-reminder>'

it('取标题和对话区折叠用同一个判断', () => {
  expect(humanText(continued)).toBe('')
  expect(humanText(reminder + '\n修一下书单页')).toBe('修一下书单页')
  expect(humanText('修一下书单页')).toBe('修一下书单页')
})

it.each(['claude', 'claudeBlocks', 'codex', 'antigravity'] as const)('%s：会话标题跳过续接摘要和系统提示，取第一条人写的消息', (kind) => {
  const session = titled(kind, [continued, reminder, reminder + '\n修一下书单页的页码', '再看看插图'])!
  expect(session.title).toBe('修一下书单页的页码')
  expect(session.prompt).toBe('修一下书单页的页码')
  expect(session.title + session.prompt).not.toMatch(/This session|Monday|system-reminder/u)
})

it.each(['claude', 'claudeBlocks', 'codex', 'antigravity'] as const)('%s：全是注入内容时退回原来的兜底标题', (kind) => {
  // 原来的兜底是日志文件名；首条提问留空，界面再按项目目录或助手名显示。
  const injected = titled(kind, [continued, reminder])!
  expect(injected.title).toBe(kind + '.jsonl')
  expect(injected.prompt).toBe('')
})

it('续接过的会话在事件区和搜索里也不显示注入文字', () => {
  const session = { ...titled('claude', [continued, '修一下书单页的页码'])!, steps: [{ id: 's', action: 'read' as const, label: 'pages.ts', status: 'done' as const, at: now }] }
  const view = mount({ running: 0, sessions: [session], conversations: {} })
  expect(view.container.querySelector('[data-monitor-region="events"]')?.textContent).toContain('修一下书单页的页码')
  expect(view.container.textContent).not.toContain('This session')
})

it('收起完整的外层配对，保留正文引用、代码和未配对的前缀', () => {
  const literal = [
    '请解释 <system-reminder>示例</system-reminder>',
    '`<system-reminder>行内代码</system-reminder>`',
    '````xml', '```', '<system-reminder>围栏示例</system-reminder>', '````',
    '<system-reminder>我写的未闭合标签',
  ].join('\n')
  const inner = '<SYSTEM-REMINDER type="info">真正的提示，忽略 `</system-reminder>`\n</system-reminder>'
  const outer = '<tools-used-before-summary>外层\n  ' + inner + '\n</tools-used-before-summary>'
  const text = literal + '\n' + outer + '\n留下这句话'
  expect(splitInjected(text)).toEqual({ kind: 'system', injected: outer, body: literal + '\n\n留下这句话' })
  expect(humanText('<system-reminder>举例\n' + reminder)).toBe('<system-reminder>举例')
})

it('正文提到的嵌套标签不与外层配对，代码里的空行和跨行反引号按原文保留', () => {
  const nested = '<system-reminder>示例 <system-reminder>内层</system-reminder></system-reminder>'
  expect(splitInjected(nested)).toBeUndefined()
  const quoted = '请查看 ``示例\n<system-reminder>代码</system-reminder>\n结束``\n\n\n第二段'
  const tagged = '<system-reminder\n type="notice">提示里有一个孤立的 `</system-reminder>'
  expect(splitInjected(quoted + '\n' + tagged)).toEqual({ kind: 'system', body: quoted, injected: tagged })
})

it('约 500 KB 的日志含 5000 个未闭合标签时，拆分和取正文合计少于 200 ms', () => {
  const orphan = '<system-reminder>' + 'x'.repeat(80) + '\n'
  const body = orphan.repeat(5000) + '</unrelated>'
  const actual = '<ide_selection>选区</ide_selection>'
  const text = body + '\n' + actual
  const start = performance.now()
  const split = splitInjected(text)
  const human = humanText(text)
  const elapsed = performance.now() - start
  expect(elapsed).toBeLessThan(200)
  expect(split).toEqual({ kind: 'system', injected: actual, body })
  expect(human).toBe(body)
})

it('已有首条提问时跳过后续提问的正文扫描', () => {
  const draft = createDraft({ identity: '/fixture', product: 'antigravity-cli', path: '/fixture' })
  ingestLines(draft, JSON.stringify(logs.antigravity.user('第一条')), now)
  const scan = vi.spyOn(fold, 'humanText')
  const later = '下一条\n' + reminder
  ingestLines(draft, JSON.stringify(logs.antigravity.user(later)), now)
  expect(scan).not.toHaveBeenCalledWith(later, 'antigravity')
  expect(draft.prompt).toBe('第一条')
})

it.each(['\n', '\r\n'])('长回复跳过开头空白行，从第一行内容起预览八行（%j）', newline => {
  const blanks = ('  ' + newline).repeat(15)
  const text = blanks + report.replaceAll('\n', newline)
  expect(text.slice(0, foldAt(text))).toBe(blanks + report.split('\n').slice(0, 8).join(newline))
  expect(foldAt(blanks + '短回复')).toBeUndefined()
})

it.each(['事件', '搜索'])('从%s定位旧提问时显示全文', source => {
  const s = session('A', { steps: [{ id: 's', action: 'read', label: '书单.ts', status: 'done', at: now - 10 }] })
  const view = mount(one([say('q', -30, report, 'user'), say('a', -5, '正在看')], { sessions: [s] }))
  expect(view.row('A#q').textContent).not.toContain('第 9 条发现')
  if (source === '事件') fireEvent.click(view.container.querySelector('[data-workbench-trace="A:s"]')!)
  else {
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '书单.ts' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getByRole('button'))
  }
  expect(view.row('A#q').dataset.focusMessage).toBe('true')
  expect(view.row('A#q').textContent).toContain('第 40 条发现')
})

it('滚动锚点在顶部回复内，新消息到达后保留展开和阅读位置', () => {
  const messages = [say('a', 0, report)]
  const view = mount(one(messages))
  const { log } = view
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.parentElement !== log) return new DOMRect(0, 0, 300, 200)
    const index = [...log.children].indexOf(this)
    return new DOMRect(0, 50 * index - log.scrollTop, 300, this === view.row('A#a') ? 800 : 50)
  })
  log.scrollTop = 440
  fireEvent.scroll(log)
  view.publish(one([...messages, say('new', 1, '新消息')]))
  expect(view.row('A#a').textContent).toContain('第 40 条发现')
  expect(view.row('A#a').getBoundingClientRect().top).toBe(-440)
  fireEvent.click(within(view.row('A#a')).getByRole('button', { name: zh['monitor.collapseQuestion'] }))
  expect(view.row('A#a').textContent).not.toContain('第 9 条发现')
})
