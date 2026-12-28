// @vitest-environment jsdom
/** 一轮以报错结束时怎么归类：三家只在写明了原因时才说是登录、额度或超时，其余照报错原文写。 */
import { readdirSync, readFileSync } from 'node:fs'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { describeFailure } from '../../src/renderer/workbench/monitor/failure.ts'
import { stoppedSessions } from '../../src/renderer/workbench/monitor/finished.ts'
import { parseQuotaResetAt, stoppedNoticeBody, stoppedReasonText } from '../../src/shared/failure-text.ts'
import { safeToolText } from '../../src/renderer/workbench/monitor/tool-text.ts'
import type { MonitorLog } from '../../src/renderer/workbench/monitor/model.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'

afterEach(() => { cleanup(); localStorage.clear() })
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name: string) => String(params?.[name]))

/** 三家各自以这段报错结束一轮。 */
const failures = {
  codex: (message: string) => ({ type: 'event_msg', payload: { type: 'turn.failed', error: { message } } }),
  claude: (message: string) => ({ type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: message }] } }),
  antigravity: (message: string) => ({ type: 'ERROR', source: 'SYSTEM', status: 'ERROR', error: message }),
} as const
function ended(product: MonitorLog['product'], row: object, at = Date.now()) {
  const draft = createDraft({ identity: '/log', product, path: '/log' })
  ingestLines(draft, JSON.stringify({ timestamp: at, ...row }), at)
  return publishDrafts([draft], at)
}
const label = (product: MonitorLog['product'], row: object) => ended(product, row).sessions[0]?.attention?.label

const texts: Record<string, readonly string[]> = {
  需要登录: ['authentication_failed', 'Not logged in · Please run /login', 'login required', 'Please log in again', 'You are signed out', 'unexpected status 401 Unauthorized: Missing bearer',
    'API Error: 401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}', 'Invalid API key · Fix external API key', 'OAuth token has expired', '请先登录', '登录已过期，请重新登录', '未登录',
    'You are not logged into Antigravity.', 'You are not signed into your account', 'Please run `codex login`', 'Session ended. Run `claude auth login` to continue', 'please run codex login --device-auth', 'Please run `/login`'],
  额度不足: ['RESOURCE_EXHAUSTED: Individual quota reached', "You've hit your usage limit. Try again at 3pm.", "You've hit your 5-hour limit · resets 12:10pm", 'rate_limit', 'Rate limit reached for requests',
    'exceeded retry limit, last status: 429 Too Many Requests', 'API Error: 429 {"type":"error","error":{"type":"rate_limit_error"}}', 'out of credits', '额度不足', '本周额度已用完',
    "You've reached your usage limit", 'You have reached your specified API usage limits. You will regain access on 2026-12-24', "You've reached your weekly limit", "You've hit your Opus limit", 'You have reached the rate limit',
    'The usage limit has been reached', 'Your account exceeded its usage limits', "You've hit your limit while the context window was loading"],
  会话超时: ['Request timed out.', 'timed_out', 'timeout', 'request timeout', 'timeout of 60000ms exceeded', 'connect ETIMEDOUT 10.0.0.1:443', '请求超时，请稍后再试', '超时',
    'The operation was aborted due to timeout', 'stream disconnected before completion: idle timeout waiting for SSE', 'timeout waiting for child process to exit', 'timeout while waiting for response headers'],
  会话错误: ['没有权限读取 /work/auth-service/config.json', 'git commit failed: author identity unknown', '找不到文件 src/pages/login.tsx', 'Cannot find module ./login', 'authorization header parser crashed',
    'ENOENT: no such file, open /project/timeout.ts', 'ENOENT: no such file, open src/rate-limit.ts', '无法读取额度文件', 'Unexpected token at line 401', 'Syntax error on line 429', '把接口的超时改成 30 秒后编译失败',
    'src/unauthorized.tsx has a syntax error', '登录页样式编译失败', 'The model is not supported', 'stream disconnected before completion',
    "You've reached your context limit", 'You have hit your context limit', 'You have reached your maximum output token limit', 'You have reached the limit of 20 attachments', 'Please run `docker login` first', 'Please run `npm run login-page` first',
    'build failed due to timeout.ts', 'build failed due to timeout setting being negative', 'build failed due to missing timeout value'],
}
it.each((['codex', 'claude', 'antigravity'] as const).flatMap(product => Object.keys(texts).map(kind => [product, kind] as const)))('%s 的报错写明原因才归类：%s', (product, kind) => {
  expect(texts[kind]!.map(text => [text, label(product, failures[product](text))])).toEqual(texts[kind]!.map(text => [text, kind]))
})

it('回复里提到登录、额度或超时，不算报错的原因', () => {
  const reply = '接口 timeout 设成 30 秒，登录页提示 login required，额度不足时提示 rate limit reached'
  expect(label('codex', { type: 'event_msg', payload: { type: 'task_complete', exit_code: 1, last_agent_message: reply } })).toBe('会话错误')
  expect(label('codex', { type: 'event_msg', payload: { type: 'task_complete', status: 'failed', last_agent_message: reply, cwd: '/work/timeout' } })).toBe('会话错误')
  expect(label('antigravity', { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', content: reply })).toBe('会话错误')
  expect(label('antigravity', { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', content: reply, error: 'internal error' })).toBe('会话错误')
  expect(label('claude', { type: 'result', is_error: true, subtype: 'error_during_execution', result: reply, errors: ['spawn failed'] })).toBe('会话错误')
  // 回复整段就是报错时照样认。
  expect(label('antigravity', { type: 'MESSAGE', source: 'MODEL', status: 'ERROR', content: 'Error: login required' })).toBe('需要登录')
  expect(label('claude', { type: 'result', is_error: true, result: "You've hit your session limit" })).toBe('额度不足')
  const result = (text: string) => label('claude', { type: 'result', is_error: true, result: text })
  expect(result("You've reached your usage limit")).toBe('额度不足')
  expect(result('You exceeded your current quota, please check your plan and billing details')).toBe('额度不足')
  expect(result('API Error: Request rejected (429) · slow down')).toBe('额度不足')
  expect(result('429 的处理和 401 的提示都改好了')).toBe('会话错误')
  expect(result('You are not logged into Claude.')).toBe('需要登录')
  expect(result('Please run `claude login`')).toBe('需要登录')
  expect(result('The operation was aborted due to timeout')).toBe('会话超时')
  expect(result('登录页在 due to timeout 时会提示 Please run `codex login`，说明 You have reached your usage limit')).toBe('会话错误')
})

it('Codex 用状态、原因或错误代码写明的，照代码归类', () => {
  const codex = (payload: object) => label('codex', { type: 'event_msg', payload })
  expect(codex({ type: 'error', message: 'request failed', codex_error_info: 'usage_limit_exceeded' })).toBe('额度不足')
  expect(codex({ type: 'error', message: 'request failed', codex_error_info: 'unauthorized' })).toBe('需要登录')
  expect(codex({ type: 'error', message: 'request failed', codex_error_info: { http_connection_failed: { http_status_code: 401 } } })).toBe('需要登录')
  expect(codex({ type: 'error', message: '{"error":{"type":"rate_limit_error","message":"slow down"}}' })).toBe('额度不足')
  expect(codex({ type: 'turn_aborted', status: 'timed_out' })).toBe('会话超时')
  expect(codex({ type: 'turn_timeout' })).toBe('会话超时')
  expect(codex({ type: 'turn.failed', error: { message: 'request failed', code: 'request_timeout' } })).toBe('会话超时')
})

it('只有一行回复、没有别的报错文字时，回复当原文带上，但不拿来猜原因', () => {
  const note = (product: MonitorLog['product'], row: object) => ended(product, row).sessions[0]?.steps.at(-1)?.note
  const claude = (row: object) => note('claude', { type: 'result', is_error: true, ...row })
  const antigravity = (row: object) => note('antigravity', { type: 'PLANNER_RESPONSE', source: 'MODEL', status: 'ERROR', ...row })
  const said = '改到一半发现 login required 的提示写错了'
  expect(claude({ result: '无法写入输出文件夹' })).toBe('会话错误：无法写入输出文件夹')
  expect(claude({ subtype: 'error_during_execution', result: said })).toBe('会话错误：' + said)
  expect(antigravity({ content: 'The model produced an invalid response' })).toBe('会话错误：The model produced an invalid response')
  expect(antigravity({ content: said, error: 'internal_error' })).toBe('会话错误：' + said)
  // 有报错文字时照旧用报错的，回复有好几行、只有一个代码的不带。
  expect(claude({ result: said, errors: ['spawn failed'] })).toBe('会话错误：spawn failed')
  expect(antigravity({ content: said, error: 'internal error' })).toBe('会话错误：internal error')
  for (const text of ['改好了两处。\n第三处没改成。', 'internal_error', '']) {
    expect.soft(claude({ result: text }), text).toBeUndefined()
    expect.soft(antigravity({ content: text, error: text ? undefined : 'x' }), text).toBeUndefined()
  }
  expect(claude({ result: '写入失败 OPENAI_API_KEY=abc123' })).not.toContain('abc123')
  expect(note('codex', { type: 'event_msg', payload: { type: 'task_complete', exit_code: 1, last_agent_message: said } })).toBeUndefined()
})

const hidden: readonly [string, string, string][] = [
  ['Authorization: Bearer', 'request failed Authorization: Bearer abcdefgh next', 'abcdefgh'],
  ['带引号的 Authorization', '{"headers":{"Authorization":"Bearer a1.b2-c3"},"ok":1}', 'a1.b2-c3'],
  ['套了一层的 Authorization', '"{\\"authorization\\":\\"Basic dXNlcjpwYXNz\\"}"', 'dXNlcjpwYXNz'],
  ['单独的 Bearer', 'sent bearer eyJhbGciOi.J9 to server', 'eyJhbGciOi'],
  ['AIza', 'API key AIzaSyA-1234567890abcdefghijklmnopqrstu rejected', 'AIzaSy'],
  ['ghp_', 'remote rejected ghp_abcdefghijklmnopqrstuvwxyz0123456789 for push', 'ghp_'],
  ['github_pat_', 'remote rejected github_pat_11ABCDEFG0abcdefgh_ijkl for push', 'github_pat_'],
  ['网址里的用户名和密码', 'cannot connect to postgres://admin:p@ss:w0rd@db.example.com:5432/app now', 'w0rd'],
  ['网址密码带斜杠', 'cannot connect to postgres://admin:p/x?9#z@db.example.com:5432/app now', 'x?9#z'],
  ['网址里只有密码', 'cannot connect to redis://:hunter2@cache:6379 now', 'hunter2'],
  ['OPENAI_API_KEY=短值', 'spawn failed OPENAI_API_KEY=abc next', 'abc'],
  ['export 带引号', 'export DB_PASSWORD="a b c" failed', 'a b c'],
  ['JSON 里的变量', '{"env":{"GITHUB_TOKEN":"short","AWS_SECRET_ACCESS_KEY": "s2"},"ok":1}', 'short'],
  ['套了一层的变量', '"{\\"MY_TOKEN\\":\\"x1y2\\"}"', 'x1y2'],
  ['DB_PWD', 'connect failed DB_PWD=q9 next', 'q9'],
  ['命令参数', 'run --client-secret=zz9 failed', 'zz9'],
]
it.each(hidden)('报错原文和步骤里去掉密钥：%s', (_, text, secret) => {
  expect(safeToolText(text)).not.toContain(secret)
  expect(safeToolText(text)).toContain('[redacted:')
  expect(safeToolText(safeToolText(text))).toBe(safeToolText(text))
  if (text.startsWith('{')) expect(JSON.parse(safeToolText(text)).ok).toBe(1)
  expect(describeFailure({ errors: ['写入失败 ' + text] }).raw).not.toContain(secret)
})
it('界面里去密钥只用 safeToolText：别的文件直接用 redactText 会漏掉 ghp_、Bearer 和网址密码', () => {
  const root = 'src/renderer/', files = (readdirSync(root, { recursive: true }) as string[]).filter(file => /\.tsx?$/u.test(file) && !file.includes('vendor/'))
  expect(files.filter(file => readFileSync(root + file, 'utf8').includes('redactText'))).toEqual(['workbench/monitor/tool-text.ts'])
})
it('普通报错、网址和代码照原样留着', () => {
  for (const text of ['unexpected status 401 Unauthorized: Missing bearer or basic authentication in header', 'Bearer authentication is required', 'open http://localhost:3000/a@2x.png', 'open http://[::1]:3000/a@2x.png', 'mail me@example.com about https://example.com/a?b=c',
    'max_tokens: 4096', 'PWD=/work/demo', 'pwd: /work/demo', 'token_count=5', 'authorization header parser crashed', 'cannot find ghp_test', 'git@github.com:a/b.git']) expect.soft(safeToolText(text), text).toBe(text)
})
it('十万字的长串去密钥、归类都不卡住页面', () => {
  for (const part of [' ', 'a', 'a_', 'a-', 'token', 'token ', '_token', 'Bearer ', 'Authorization:', 'Authorization: Bearer', 'http://a:', 'a://', 'a:a@', 'http://a:b/', '"token":"', 'MY_KEY=\\"', 'AIza', 'ghp_', '\\', '额度', 'hit your ', '429 ']) {
    const text = part.repeat(Math.ceil(100_000 / part.length)), start = performance.now()
    describeFailure({ errors: [text] })
    describeFailure({ reply: text })
    describeFailure({ reply: 'OPENAI_API_KEY=' + text })
    describeFailure({ reply: 'OPENAI_API_KEY="' + text })
    expect.soft(performance.now() - start, part).toBeLessThan(1000)
  }
})

it.each([
  ['短的变量值', '部署失败 OPENAI_API_KEY=q7x 重试', 'q7x'],
  ['ghp_', '推送失败 ghp_Zz9abcdefghijklmnopqrstuvwxyz012345', 'Zz9'],
  ['AIza', '换成 AIzaSyQ7-1234567890abcdefghijklmnopqrstu', 'SyQ7'],
  ['Bearer', '请求带上 Bearer q7w8e9r0t1', 'q7w8'],
  ['网址里的密码，标题在 @ 前面就截断了', '克隆 https://me:q7hunter2@example.com/a.git', 'q7h'],
])('出错会话的标题带着密钥，整页和搜索结果都不显示：%s', (_, title, secret) => {
  const at = Date.now(), draft = createDraft({ identity: '/log', product: 'codex', path: '/log' })
  ingestLines(draft, [{ type: 'event_msg', payload: { type: 'user_message', message: title } }, { type: 'event_msg', payload: { type: 'agent_message', message: '部署脚本跑到一半 ' + title } }, failures.codex('spawn failed')]
    .map(row => JSON.stringify({ timestamp: at, ...row })).join('\n'), at)
  const published = publishDrafts([draft], at), said = published.sessions[0]!
  // 日志里自己起的会话名不经过截短，也要去掉。
  for (const monitor of [{ ...published, ready: true }, { ...published, ready: true, sessions: [{ ...said, title }] }]) {
    const view = render(<WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, failed: false, sending: false })} useMonitor={select => select(monitor)}
      sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
    const events = view.container.querySelector('[data-monitor-region="events"]')!
    const word = title.split(' ')[0]!
    expect(events.querySelector('li')!.textContent).toContain(word)
    expect(events.querySelector('details')!.textContent).toContain(word)
    expect(events.outerHTML).not.toContain(secret)
    expect(view.container.querySelector('[data-monitor-region="activity"]')!.outerHTML).not.toContain(secret)
    fireEvent.change(view.container.querySelector('input[type="search"]')!, { target: { value: word } })
    const hits = [...view.container.querySelectorAll(`[aria-label="${zh['monitor.searchResults']}"] button`)]
    expect(hits.length).toBeGreaterThan(0)
    for (const hit of hits) expect(hit.outerHTML).not.toContain(secret)
    view.unmount()
  }
})

it('认不出原因时，事件和需要关注里写报错原文，密钥去掉；认出来的只写原因', () => {
  const secret = 'sk-' + 'a1B2c3D4'.repeat(5)
  const page = (message: string) => {
    const monitor = { ...ended('codex', failures.codex(message)), ready: true }
    const view = render(<WorkbenchShell t={t} useActivity={select => select({ steps: [], trace: [], files: [], file: null, failed: false, sending: false })} useMonitor={select => select(monitor)}
      sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />)
    const events = view.container.querySelector('[data-monitor-region="events"]')!
    const got = { row: events.querySelector('li')!.textContent!, menu: events.querySelector('details')!.textContent!, all: view.container.textContent! }
    view.unmount()
    return got
  }
  const unknown = page(`git commit failed: author identity unknown ${secret}\n第二行`)
  expect(unknown.row).toContain('会话错误：git commit failed: author identity unknown')
  expect(unknown.menu).toContain('会话错误：git commit failed: author identity unknown')
  expect(unknown.all).not.toContain(secret)
  expect(unknown.all).not.toContain('第二行')
  const leaked = page('clone failed https://me:hunter2@example.com/a.git OPENAI_API_KEY=abc123 Authorization: Bearer q1w2e3')
  expect(leaked.row).toContain('会话错误：clone failed https://')
  for (const part of ['hunter2', 'abc123', 'q1w2e3']) expect(leaked.all).not.toContain(part)
  const flagged = page('This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request.')
  expect(flagged.row).toContain('会话错误：内容被判为可能有网络安全风险，没做完就停了。换个说法重新发一次')
  const known = page('Request timed out while calling the model')
  expect(known.row).toContain('会话超时')
  expect(known.row + known.menu).not.toContain('Request timed out')
})

it('解析三种真实额度恢复时间写法与跨过午夜，读不准时不猜', () => {
  // 2026-04-10 20:10 Asia/Taipei (= 12:10 UTC)
  const evening = Date.parse('2026-04-10T12:10:00Z')
  expect(parseQuotaResetAt("You've hit your 5-hour limit · resets 9:50pm (Asia/Taipei)", evening))
    .toBe(Date.parse('2026-04-10T13:50:00Z'))
  expect(parseQuotaResetAt('resets 9pm (Asia/Taipei)', evening))
    .toBe(Date.parse('2026-04-10T13:00:00Z'))
  // 2026-04-10 10:15 Asia/Taipei (= 02:15 UTC)
  const morning = Date.parse('2026-04-10T02:15:00Z')
  expect(parseQuotaResetAt('resets 11:30am (Asia/Taipei)', morning))
    .toBe(Date.parse('2026-04-10T03:30:00Z'))
  // 跨过午夜：2026-04-10 22:30 Asia/Taipei (= 14:30 UTC)，resets 1:15am -> 2026-04-11 01:15 Asia/Taipei (= 2026-04-10T17:15:00Z)
  const lateNight = Date.parse('2026-04-10T14:30:00Z')
  expect(parseQuotaResetAt('resets 1:15am (Asia/Taipei)', lateNight))
    .toBe(Date.parse('2026-04-10T17:15:00Z'))
  // 跨过月末与年末午夜：2026-12-31 23:20 Asia/Taipei (= 15:20 UTC)，resets 12:30am -> 2027-01-01 00:30 Asia/Taipei (= 2026-12-31T16:30:00Z)
  const newYearEve = Date.parse('2026-12-31T15:20:00Z')
  expect(parseQuotaResetAt('resets 12:30am (Asia/Taipei)', newYearEve))
    .toBe(Date.parse('2026-12-31T16:30:00Z'))
  // 读不准当没有，不猜
  expect(parseQuotaResetAt('resets 9:50pm', evening)).toBeUndefined()
  expect(parseQuotaResetAt('resets 9:50pm (PST)', evening)).toBeUndefined()
  expect(parseQuotaResetAt('resets 9:50pm (Mars/Olympus)', evening)).toBeUndefined()
  expect(parseQuotaResetAt('resets 13:00pm (Asia/Taipei)', evening)).toBeUndefined()
  expect(parseQuotaResetAt('Try again later', evening)).toBeUndefined()
})

it('停下原因复用分类，休眠和连接断开都归为网络断了', () => {
  const at = Date.parse('2026-04-10T12:10:00Z')
  const withReset = describeFailure({ errors: ["You've hit your 5-hour limit · resets 9:50pm (Asia/Taipei)"] }, at)
  expect(withReset.stopped).toEqual({ reason: 'quota', resetsAt: Date.parse('2026-04-10T13:50:00Z') })
  expect(stoppedNoticeBody(withReset.stopped)).toMatch(/^没做完，停下了：额度用完，\d{2}:\d{2} 恢复$/u)

  const noReset = describeFailure({ errors: ['You have reached your weekly limit'] }, at)
  expect(noReset.stopped).toEqual({ reason: 'quota' })
  expect(stoppedNoticeBody(noReset.stopped)).toBe('没做完，停下了：额度用完')

  const signedOut = describeFailure({ errors: ['Please run /login'] }, at)
  expect(signedOut.stopped).toEqual({ reason: 'signed-out' })
  expect(stoppedNoticeBody(signedOut.stopped)).toBe('没做完，停下了：需要重新登录')

  for (const text of [
    'Your computer went to sleep mid-response',
    'Connection lost while streaming',
    'Connection dropped mid-response',
    'Request timed out after 30s',
  ]) {
    const net = describeFailure({ errors: [text] }, at)
    expect(net.stopped, text).toEqual({ reason: 'offline' })
    expect(stoppedNoticeBody(net.stopped), text).toBe('没做完，停下了：网络断了')
    // 单行 reply（含句首 your）同样认得出
    expect(describeFailure({ reply: text }, at).stopped, `reply:${text}`).toEqual({ reason: 'offline' })
  }

  const other = describeFailure({ errors: ['unexpected 500 internal error'] }, at)
  expect(other.stopped).toEqual({ reason: 'error' })
  expect(stoppedNoticeBody(other.stopped)).toBe('没做完，停下了：服务出错')
  expect(stoppedReasonText(other.stopped)).toBe('服务出错')
})

it('不该报停下的情形：工具出错、用户打断、正常结束、子任务、exec、非交互、中台派活、之后又动起来', () => {
  const now = Date.parse('2026-04-10T12:10:00Z')
  const since = now - 10 * 60_000
  const run = (product: MonitorLog['product'], path: string, rows: object[]) => {
    const draft = createDraft({ identity: path, product, path })
    ingestLines(draft, rows.map(row => JSON.stringify({ timestamp: now - 1000, ...row })).join('\n'), now)
    return publishDrafts([draft], now).sessions
  }
  // 1. 工具步骤出错（不是 failTurn）
  const toolErr = run('claude', '/tool-err.jsonl', [
    { type: 'user', cwd: '/proj/a', entrypoint: 'cli', message: { content: '跑测试' } },
    { type: 'assistant', cwd: '/proj/a', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'user', cwd: '/proj/a', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'exit 1' }] } },
  ])
  expect(stoppedSessions(toolErr, [], since, now)).toEqual([])

  // 2. 用户自己打断（turn_aborted）
  const aborted = run('codex', '/aborted.jsonl', [
    { type: 'session_meta', payload: { id: 'aborted', cwd: '/proj/b', source: 'cli' } },
    { type: 'event_msg', payload: { type: 'user_message', message: '改代码' } },
    { type: 'event_msg', payload: { type: 'turn_aborted' } },
  ])
  expect(stoppedSessions(aborted, [], since, now)).toEqual([])

  // 3. 正常结束
  const done = run('claude', '/done.jsonl', [
    { type: 'user', cwd: '/proj/c', entrypoint: 'cli', message: { content: '写完' } },
    { type: 'assistant', cwd: '/proj/c', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: '已写完。' }] } },
  ])
  expect(stoppedSessions(done, [], since, now)).toEqual([])

  // 4. 子任务
  const sub = run('claude', '/sub.jsonl', [
    { type: 'user', cwd: '/proj/d', isSidechain: true, message: { content: '子任务' } },
    { type: 'assistant', isSidechain: true, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'rate_limit' }] } },
  ])
  expect(stoppedSessions(sub, [], since, now)).toEqual([])

  // 5. codex exec
  const exec = run('codex', '/exec.jsonl', [
    { type: 'session_meta', payload: { id: 'exec-1', cwd: '/proj/e', source: 'exec' } },
    { type: 'event_msg', payload: { type: 'turn.failed', error: { message: 'quota exceeded' } } },
  ])
  expect(stoppedSessions(exec, [], since, now)).toEqual([])

  // 6. Claude 非交互命令（sdk-cli）
  const sdk = run('claude', '/sdk.jsonl', [
    { type: 'user', cwd: '/proj/f', entrypoint: 'sdk-cli', message: { content: '单次执行' } },
    { type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'Connection lost' }] } },
  ])
  expect(stoppedSessions(sdk, [], since, now)).toEqual([])

  // 7. 中台派的活
  const hub = run('claude', '/hub.jsonl', [
    { type: 'user', cwd: '/proj/g', entrypoint: 'cli', message: { content: 'Agent 自动化中台按规则「巡检」把这件活派给你。' } },
    { type: 'assistant', isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'Connection lost' }] } },
  ])
  expect(stoppedSessions(hub, [], since, now)).toEqual([])

  // 8. 停下之后用户又说话或会话动起来，不再算停下
  const resumedClaude = run('claude', '/resumed-c.jsonl', [
    { type: 'user', cwd: '/proj/h', entrypoint: 'cli', timestamp: now - 5000, message: { content: '第一轮' } },
    { type: 'assistant', cwd: '/proj/h', timestamp: now - 4000, isApiErrorMessage: true, message: { content: [{ type: 'text', text: 'Connection lost' }] } },
    { type: 'user', cwd: '/proj/h', entrypoint: 'cli', timestamp: now - 2000, message: { content: '继续' } },
  ])
  expect(stoppedSessions(resumedClaude, [], since, now)).toEqual([])

  const resumedCodex = run('codex', '/resumed-k.jsonl', [
    { type: 'session_meta', timestamp: now - 5000, payload: { id: 'k1', cwd: '/proj/i', source: 'cli' } },
    { type: 'event_msg', timestamp: now - 4000, payload: { type: 'turn.failed', error: { message: 'Connection lost' } } },
    { type: 'event_msg', timestamp: now - 2000, payload: { type: 'user_message', message: '继续' } },
  ])
  expect(stoppedSessions(resumedCodex, [], since, now)).toEqual([])
})

const row = (type: string, payload: object = {}) => ({ type: 'event_msg', payload: { type, ...payload } })
function stops(product: MonitorLog['product'], rows: object[], path = '/停.jsonl') {
  const now = Date.now(), draft = createDraft({ identity: path, product, path })
  ingestLines(draft, rows.map((one, index) => JSON.stringify({ timestamp: now - 60_000 + index * 1000, ...one })).join('\n') + '\n', now)
  const { sessions } = publishDrafts([draft], now)
  return { sessions, found: stoppedSessions(sessions, [], now - 600_000, now) }
}
const codexHead = [{ type: 'session_meta', payload: { id: '甲', cwd: '/项目', source: 'cli' } }, row('user_message', { message: '改代码' })]

it.each([['推理', row('agent_reasoning', { text: '接着想' })], ['新回复', row('item_completed', { item: { type: 'AgentMessage', text: '好了' } })], ['又开始一步', row('item_started')],
  ['自己重试', row('error', { will_retry: true, message: '重试' })], ['跑命令', row('exec_command_begin')]] as const)('Codex 报错后自己接着做了，不算停下（%s）', (_, next) => {
  const failed = [...codexHead, row('error', { message: 'Connection lost' })]
  expect(stops('codex', failed).found).toHaveLength(1)
  expect(stops('codex', [...failed, next]).found).toEqual([])
})

it('用户自己打断的，带着退出码也不算停下', () => {
  expect(stops('codex', [...codexHead, row('turn_aborted', { reason: 'interrupted', exit_code: 130 })]).found).toEqual([])
})

it('同一轮接连几条报错只算一次停下，恢复时间留着；他再发一句又断了，算新的一次', () => {
  const head = { type: 'user', cwd: '/项目', entrypoint: 'cli', message: { content: '改代码' } }
  const quota = failures.claude("You've hit your 5-hour limit · resets 9:50pm (Asia/Taipei)"), other = failures.claude('unexpected 500 internal error')
  const [first] = stops('claude', [head, quota]).found, [both] = stops('claude', [head, quota, other]).found
  expect(first!.stopped.resetsAt).toBeGreaterThan(0)
  expect([both!.issue.id, both!.stopped.reason, both!.stopped.resetsAt !== undefined]).toEqual([first!.issue.id, 'quota', true])
  expect(stops('claude', [head, quota, { ...head, message: { content: '继续' } }, other]).found[0]!.issue.id).not.toBe(first!.issue.id)
})

it('同一个项目里先开的会话停下了，也照样提醒；点了继续还在跑时不再算', () => {
  const rows = (id: string) => [{ type: 'user', cwd: '/项目', sessionId: id, entrypoint: 'cli', message: { content: id } }, failures.claude('Connection lost')]
  const old = stops('claude', rows('甲'), '/甲.jsonl').sessions, later = stops('claude', rows('乙').slice(0, 1), '/乙.jsonl').sessions, now = Date.now()
  expect(stoppedSessions([...old, ...later], [], now - 600_000, now).map(({ session }) => session.id)).toEqual([old[0]!.id])
  const task = { taskId: '一', requestId: '一', mode: 'resume' as const, agent: 'claude' as const, sessionId: old[0]!.id, phase: 'sent' as const, startedAt: now }
  expect(stoppedSessions(old, [task], now - 600_000, now)).toEqual([])
})
