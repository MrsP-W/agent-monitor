import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { nativePoints } from '../../src/renderer/workbench/monitor/stuck.ts'
import { readCards } from '../../src/main/autoloop.ts'
import type { MonitorSession } from '../../src/renderer/workbench/monitor/model.ts'
import { activityExplainSnapshot, cardExplainParts } from '../../src/renderer/workbench/monitor/explain-text.ts'
import { mkdtemp, mkdir, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import * as fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { standaloneFixture } from './monitor-standalone-fixture.ts'
import { isExplainSensitive } from '../../src/main/explain-sensitive.ts'
import { redactExplainText } from '../../src/main/explain.ts'
import type { ExplainRequest } from '../../src/main/ipc.ts'

const cardParts = (question: string) => ({questions: [{question, options: []}]})
const idle = {sequence: [], idleMinutes: 0, failureCount: 0, lastFailed: false, consecutiveFailures: false, sameTypeRetry: false}

vi.mock('electron', () => ({}))
async function hostFixture() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'explain-review-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const cwd = join(home, 'demo')
  await mkdir(cwd)
  await mkdir(join(home, '.dsh'))
  await writeFile(join(home, '.dsh/.credentials.yaml'), JSON.stringify({ version: 1, refs: { OPENAI_API_KEY: 'test-key' } }), { mode: 0o600 })
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  const settings = host.bridge.settings!
  await settings.set('approval', false)
  await settings.addExplainProject(cwd)
  await settings.setExplain(true)
  const request: ExplainRequest = { kind: 'card', cwd, parts: cardParts('是否继续？') }
  return { ...host, settings, home, cwd, request }
}

const sensitive = { ok: false, reason: 'sensitive' }
it('仅有 title 的原生题干进入请求体，完整题干命中敏感词时停止', async () => {
  const {bridge, request, explainFetch, settings} = await hostFixture()
  await settings.addExplainWord('月亮馆')
  const now = Date.now()
  const ask = (title: string) => {
    const draft = createDraft({identity: 'native', path: '/fixture', product: 'claude'})
    const content = [{type: 'tool_use', name: 'AskUserQuestion', id: 'q', input: {questions: [{title}]}}]
    ingestLines(draft, JSON.stringify({type: 'assistant', timestamp: now, message: {content}}) + '\n', now)
    const point = nativePoints(publishDrafts([draft], now).sessions, {}, now)[0]!
    return bridge.explain({...request, parts: cardExplainParts(point)!})
  }
  explainFetch.mockResolvedValueOnce(shortReply())
  expect(await ask('何时发布？')).toMatchObject({ok: true})
  expect(JSON.parse(String(explainFetch.mock.lastCall![1].body)).input).toContain('何时发布？')
  expect(await ask('问'.repeat(9000) + '月亮馆')).toEqual(sensitive)
  expect(explainFetch).toHaveBeenCalledOnce()
})

it('先判敏完整的选项键值对和整张卡片，再截断和外发', async () => {
  const {bridge, request, explainFetch, settings} = await hostFixture()
  for (const [label, description] of [['收件地址', '月亮市星光区彩虹路88号'], ['密码', 'MyPass123']]) {
    const questions = [{question: '确认？', options: [{label, description}]}]
    expect(await bridge.explain({...request, parts: {questions}})).toEqual(sensitive)
  }
  await settings.addExplainWord('结尾（单选）\n- 继续')
  const questions = [{question: '问'.repeat(9000) + '结尾', options: [{label: '继续'}]}]
  expect(await bridge.explain({...request, parts: {questions}})).toEqual(sensitive)
  expect(explainFetch).not.toHaveBeenCalled()
  expect((await settings.get()).explain.monthTokens).toBe(0)
})

it('原路径和真实路径均无敏感词时仍检查规范化路径，缓存命中也复查', async () => {
  const {bridge, request, cwd, settings, explainFetch} = await hostFixture()
  const actual = join(cwd, 'public')
  await mkdir(join(actual, 'team'), {recursive: true})
  await symlink(actual, join(cwd, 'alias'))
  const ask = {...request, cwd: cwd + '/alias/./team'}
  await settings.addExplainWord('alias/team')
  expect(await bridge.explain(ask)).toEqual(sensitive)
  expect(explainFetch).not.toHaveBeenCalled()
  explainFetch.mockResolvedValueOnce(shortReply())
  expect(await bridge.explain({...request, cwd: join(actual, 'team')})).toMatchObject({ok: true})
  expect(await bridge.explain(ask)).toEqual(sensitive)
  expect(explainFetch).toHaveBeenCalledOnce()
})

it('完整检查每道题和选项，包括发送长度以外的敏感词', async () => {
  const {bridge, request, explainFetch, settings} = await hostFixture()
  await settings.addExplainWord('月亮馆')
  const hidden = '。'.repeat(9000) + '月亮馆'
  for (const field of ['question', 'label', 'description']) {
    const parts = {questions: [...cardParts('第一题').questions, {
      question: field === 'question' ? hidden : '第二题',
      options: [{label: field === 'label' ? hidden : '甲', description: field === 'description' ? hidden : ''}],
    }]}
    expect(await bridge.explain({...request, parts})).toEqual(sensitive)
  }
  expect(await bridge.explain({...request, parts: cardParts('。'.repeat(200001))})).toEqual({ok: false, reason: 'invalid'})
  const parts = {questions: Array.from({length: 4}, () => ({question: '。'.repeat(100001), options: []}))}
  expect(await bridge.explain({...request, parts})).toEqual({ok: false, reason: 'invalid'})
  expect(explainFetch).not.toHaveBeenCalled()
})
it.each(['ghu_token', 'ghs_token', 'ghr_token', 'github_pat_token', 'ASIA' + 'A'.repeat(16), 'AIza' + 'a'.repeat(35),
  'Authorization: Basic dGVzdA==', 'postgres://admin:x@db:5432', ...['api-key', 'secret', 'token', 'access_key', 'privateKey', 'client-secret', 'pwd'].map(s => s + '=私密值'),
  ...['姓名', '收件人', '联系人', '地址', '收件地址', '住址', '联系电话'].map(s => s + '：私密值')])('凭据和个人资料拦截与去敏 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(true)
  expect(redactExplainText(sample)).not.toContain(sample.includes('私密值') ? '私密值' : sample)
})
it.each(['127.44.1.2', '100.64.0.1', '100.127.255.255', '169.254.1.2', '::1', '0:0:0:0:0:0:0:1', 'fc01::3', 'FDFF::1', 'fe80::abcd', 'febf::1',
  '::ffff:a01:203', '::ffff:192.168.2.2', 'localhost', 'mail.lan', 'vpn.intranet', 'git.localdomain', 'nas.home.arpa'])('本机及内网地址拦截与去敏 %s', address => {
  expect(isExplainSensitive(address, [])).toBe(true)
  expect(redactExplainText(address)).not.toContain(address)
})

it('复查真实目录，拒绝链接越界、目标替换、缺失和敏感别名', async () => {
  const { bridge, cwd, home, settings, request, explainFetch } = await hostFixture()
  const outside = join(home, 'outside')
  await mkdir(outside)
  await symlink(outside, join(cwd, 'link'))
  const project = { ok: false, reason: 'project' }
  expect(await bridge.explain({ ...request, cwd: join(cwd, 'link') })).toEqual(project)
  expect(await bridge.explain({ ...request, cwd: join(cwd, 'missing') })).toEqual(project)
  const alias = join(home, 'localhost')
  await symlink(cwd, alias)
  expect(await settings.addExplainProject(alias)).toEqual(sensitive)
  await settings.addExplainWord('总账')
  const privateTarget = join(home, '总账')
  await mkdir(privateTarget)
  await symlink(privateTarget, join(home, 'innocent'))
  expect(await settings.addExplainProject(join(home, 'innocent'))).toEqual(sensitive)
  const ordinary = join(home, 'alias')
  await symlink(outside, ordinary)
  expect(await settings.addExplainProject(ordinary)).toMatchObject({ explain: { projects: [cwd, outside] } })
  await rename(cwd, cwd + '-old')
  await symlink(home, cwd)
  expect(await bridge.explain(request)).toEqual(project)
  expect(explainFetch).not.toHaveBeenCalled()
})

it('响应带正用量但无输出也先扣量', async () => {
  const { bridge, request, settings, explainFetch, pageWindow } = await hostFixture()
  const refreshed = vi.fn()
  pageWindow.addEventListener('monitor-settings-changed', refreshed)
  explainFetch.mockResolvedValue(Response.json({ usage: { total_tokens: 57 }, output: [] }))
  expect(await bridge.explain(request)).toEqual({ ok: false, reason: 'invalid' })
  expect((await settings.get()).explain.monthTokens).toBe(57)
  expect(refreshed).toHaveBeenCalledOnce()
})
it('请求先预留输入和输出，预算不足的缓存命中仍成功', async () => {
  const { bridge, request, settings, explainFetch } = await hostFixture()
  explainFetch.mockResolvedValueOnce(Response.json({ usage: { total_tokens: 1_999_500 }, output: [{ content: [{ type: 'output_text', text: '确认中' }] }] }))
  expect(await bridge.explain(request)).toMatchObject({ ok: true, cached: false })
  expect(await bridge.explain({ ...request, parts: cardParts('新问题') })).toEqual({ ok: false, reason: 'budget' })
  expect(await bridge.explain(request)).toMatchObject({ ok: true, cached: true })
  expect((await settings.get()).explain.monthTokens).toBe(1_999_500)
  expect(explainFetch).toHaveBeenCalledOnce()
})
it('旧版读取和修改开关后，再升级仍保留解读设置；未来月份用量不被清除', async () => {
  const { home, settings } = await hostFixture()
  await settings.addExplainWord('项目甲')
  const switches = join(home, 'monitor-settings.json')
  const sidecar = join(home, 'monitor-explain.json')
  expect(JSON.parse(await readFile(switches, 'utf8'))).toEqual(['approval'])
  const saved = JSON.parse(await readFile(sidecar, 'utf8'))
  await writeFile(sidecar, JSON.stringify({ ...saved, month: '2099-01', monthTokens: 115 }))
  await writeFile(switches, JSON.stringify(['keepInTray']))
  const next = await standaloneFixture(home)
  try {
    expect(await next.bridge.settings!.get()).toMatchObject({ disabled: ['keepInTray'], explain: { enabled: true, month: '2099-01', monthTokens: 115, sensitiveWords: ['项目甲'] } })
  } finally { next.dispose() }
})

it('允许的链接目录可从别名或真实路径进入，链接改指向后原授权失效', async () => {
  const { settings, bridge, request, explainFetch, home } = await hostFixture()
  const target = join(home, 'workspace')
  const link = join(home, 'alias')
  const child = join(target, 'child')
  await mkdir(child, { recursive: true })
  await symlink(target, link)
  expect(await settings.addExplainProject(link)).toMatchObject({ explain: { projects: [request.cwd, target] } })
  explainFetch.mockResolvedValueOnce(Response.json({ usage: { total_tokens: 13 }, output: [{ content: [{ type: 'output_text', text: '等确认' }] }] }))
  expect(await bridge.explain({ ...request, cwd: join(link, 'child') })).toMatchObject({ cached: false })
  expect(await bridge.explain({ ...request, cwd: child })).toMatchObject({ cached: true })
  await rm(link)
  await symlink(home, link)
  expect(await bridge.explain({ ...request, cwd: link })).toEqual({ ok: false, reason: 'project' })
  expect(await settings.addExplainProject('')).toEqual({ ok: false, reason: 'project' })
  expect(await bridge.explain({ ...request, cwd: '' })).toEqual({ ok: false, reason: 'project' })
  expect(explainFetch).toHaveBeenCalledOnce()
})

it('多题卡按题分组选项，截断区以外的选项说明变化也使缓存失效，活动按分钟说明静默时长', async () => {
  const { bridge, request, explainFetch } = await hostFixture()
  explainFetch.mockImplementation(async () => shortReply())
  const ask = (suffix: string) => bridge.explain({...request, parts: {questions: [
    {question: '发给谁', options: [{label: '项目组', description: '会收到通知', multi: true}, {label: '负责人', multi: true}]},
    {question: '何时发布', options: [{label: '今晚', description: '需要值班'}, {label: '稍后', description: '字'.repeat(7000) + suffix}]},
  ]}})
  expect(await ask('一')).toMatchObject({ cached: false })
  expect(await ask('二')).toMatchObject({ cached: false })
  const input = (i: number) => JSON.parse(JSON.parse(String(explainFetch.mock.calls[i]![1].body)).input.split('\n')[1])
  expect(input(0)).toContain('发给谁（多选）\n- 项目组：会收到通知\n- 负责人\n\n何时发布（单选）\n- 今晚：需要值班')
  expect(input(1)).toBe(input(0))
  expect(await bridge.explain({ ...request, kind: 'activity', parts: {...idle, idleMinutes: 80} })).toMatchObject({ ok: true })
  expect(input(2)).toContain('距最后一次动静 80 分钟')
})

it('拆分预览版合并设置，再次启动仍保留开关、用量和敏感词', async () => {
  const { home, cwd } = await hostFixture()
  const switches = join(home, 'monitor-settings.json')
  const sidecar = join(home, 'monitor-explain.json')
  const explain = { ...JSON.parse(await readFile(sidecar, 'utf8')), projects: [cwd], monthTokens: 39, sensitiveWords: ['项目甲'] }
  await rm(sidecar)
  await writeFile(switches, JSON.stringify({ disabled: ['approval'], explain }))
  const next = await standaloneFixture(home)
  try {
    expect(await next.bridge.settings!.get()).toMatchObject({ disabled: ['approval'], explain })
    expect(JSON.parse(await readFile(switches, 'utf8'))).toEqual(['approval'])
    expect(JSON.parse(await readFile(sidecar, 'utf8'))).toEqual(explain)
  } finally { next.dispose() }
})

it('剩余额度可支付输出但不足以支付输入时在请求前拦住', async () => {
  const { bridge, request, explainFetch } = await hostFixture()
  explainFetch.mockResolvedValueOnce(Response.json({ usage: { total_tokens: 1_998_500 }, output: [{ content: [{ type: 'output_text', text: '等确认' }] }] }))
  await bridge.explain(request)
  expect(await bridge.explain({ ...request, parts: cardParts('怎样继续'.repeat(500)) })).toEqual({ ok: false, reason: 'budget' })
  expect(explainFetch).toHaveBeenCalledOnce()
})

it.each(['customerName: 资料甲', '{"shipping_address":"资料甲"}', String.raw`{\"api_key\":\"资料甲\"}`,
  String.raw`{\'收件人\'：\'资料甲\'}`, '{"Authorization":"Basic dGVzdDox"}', String.raw`{\"authorization\":\"Basic dGVzdDox\"}`,
  'bind:::1', 'ipv6:::1', 'bind:fd00::1', 'node1:fe80::1', '0.0.0.0', '::'])('二审判敏和去敏覆盖 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(true)
  const masked = redactExplainText(sample)
  expect(masked).toContain('[已隐藏]')
  expect(masked).not.toMatch(/资料甲|dGVzdDox/u)
})

it.each(['pnpm@11.28.5', 'vitest@3.0.0', '@types/node@22.0.0', 'name: compile', 'contact: build', 'rename: x', 'prefixcustomerName: docs'])('二审普通软件信息继续解读 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(false)
  expect(redactExplainText(sample)).toBe(sample)
})

it('二审撤销显示的真实目录不连带撤销旧别名的目标', async () => {
  const { home, cwd, bridge, request, settings, explainFetch } = await hostFixture()
  const other = join(home, 'other')
  await settings.removeExplainProject(cwd)
  await rename(cwd, other)
  await symlink(other, cwd)
  await settings.addExplainProject(cwd)
  await settings.addExplainProject(other)
  await rm(cwd)
  await mkdir(cwd)
  await settings.addExplainProject(cwd)
  expect((await settings.removeExplainProject(cwd)).explain.projects).toEqual([other])
  expect(await bridge.explain(request)).toEqual({ ok: false, reason: 'project' })
  explainFetch.mockResolvedValueOnce(Response.json({ usage: { total_tokens: 2 }, output: [{content: [{type: 'output_text', text: '等待'}]}] }))
  expect(await bridge.explain({ ...request, cwd: other })).toMatchObject({ ok: true })
})

it('卡片的实际请求体只含题干与同题选项，纯批准只含提示', async () => {
  const {request, bridge, explainFetch} = await hostFixture()
  explainFetch.mockImplementation(async () => shortReply())
  const extra = {title: '会话标记', error: '故障标记', approval: {command: 'deploy-private'}, steps: [{targetPath: '/outside/report.txt'}]}
  for (const options of [[{label: '现在', description: '需要值班', multi: true, ...extra}], []]) {
    const parts = {...extra, questions: [{question: '允许发布吗？', options, ...extra}]}
    expect(await bridge.explain({...request, parts})).toMatchObject({ok: true})
    const body = JSON.parse(String(explainFetch.mock.lastCall![1].body))
    const expected = options.length ? '允许发布吗？（多选）\n- 现在：需要值班' : '允许发布吗？'
    expect(body.input).toBe('<片段>\n' + JSON.stringify(expected) + '\n</片段>')
    expect(body.instructions).toContain('不超过 5 行')
    expect(body.instructions).not.toContain('报错原因')
    expect(JSON.stringify(body)).not.toMatch(/会话标记|故障标记|deploy-private|report\.txt/u)
  }
})

it('autoloop 只用完整题干和选项解读，截短的卡片、含中转凭据的预览和通知不送出', () => {
  const owner = '本机中转凭据'
  const ask = {id: 1, version: 1, state: 'open', kind: 'ask', title: '内部标题', text: '是否继续？', options: ['继续']}
  const parts = (change: object) => {
    const [card] = readCards({cards: [{...ask, ...change}]}, owner)!.cards
    return cardExplainParts({kind: 'request', key: 'q', text: '内部标题和正文', at: null, card: {...card!, serviceId: 'local'}})
  }
  expect(parts({})).toEqual({questions: [{question: ask.text, options: [{label: '继续'}]}]})
  expect(parts({text: '问'.repeat(4000) + '月亮馆'})).toBeUndefined()
  expect(parts({options: ['答'.repeat(500) + '月亮馆']})).toBeUndefined()
  expect(parts({text: owner})).toBeUndefined()
  expect(parts({kind: 'notice'})).toBeUndefined()
})

it('带文件路径、命令和回执的会话经桥达到请求体时只剩活动统计', async () => {
  const {request, bridge, explainFetch} = await hostFixture()
  const session: MonitorSession = {
    id: 'session-private', agent: 'codex', title: '会话标题标记', surface: 'cli', status: 'running', startedAt: 100,
    cwd: request.cwd, files: [], prompt: '自由文本标记', steps: [
      {id: 's1', sourceCwd: request.cwd, callId: 'read1', action: 'read', label: '/outside/report.txt', at: 200, status: 'done'},
      {id: 's2', sourceCwd: request.cwd, callId: 'sh1', action: 'read', label: 'report.txt', command: 'privatecmd report.txt', at: 300, status: 'error'},
      {id: 's3', sourceCwd: request.cwd, callId: 'sh2', action: 'command', label: 'deploy-private', at: 400, status: 'error'},
    ],
  }
  const {parts} = activityExplainSnapshot(session, {sessionId: session.id, limited: false, messages: [
    {id: 'm', role: 'tool', kind: 'call', toolName: 'Bash', text: 'privatecmd report.txt', at: 300, callId: 'sh1'},
    {id: 'r', role: 'tool', kind: 'result', status: 'error', text: '报错文本标记', at: 500, callId: 'sh2'},
  ]}, 600500)
  expect(parts).toEqual({sequence: ['read', 'command', 'command'], idleMinutes: 10, failureCount: 2,
    lastFailed: true, consecutiveFailures: true, sameTypeRetry: true})
  explainFetch.mockResolvedValueOnce(shortReply())
  const injected = {...parts, steps: session.steps, title: session.title, question: session.prompt, workdir: request.cwd}
  expect(await bridge.explain({...request, kind: 'activity', parts: injected})).toMatchObject({ok: true})
  const body = JSON.parse(String(explainFetch.mock.lastCall![1].body))
  expect(JSON.parse(body.input.split('\n')[1])).toBe([
    '动作统计：读取文件×1、运行命令×2、失败×2', '最近动作（由早到晚）：读取文件 → 运行命令 → 运行命令',
    '距最后一次动静 10 分钟', '最后一步失败：是', '连续失败：是', '连续同类重试迹象：是',
  ].join('\n'))
  expect(body.instructions).toContain('不超过 3 行')
  expect(JSON.stringify(body)).not.toContain(request.cwd)
  expect(JSON.stringify(body)).not.toMatch(/privatecmd|deploy-private|会话标题标记|报错文本标记|report\.txt|自由文本标记|session-private|sh1/u)
})

it('二审完整扫描宽限范围内的原文，截断在判敏之后', async () => {
  const { request, bridge, explainFetch } = await hostFixture()
  const long = '问'.repeat(195_000)
  const parts = {questions: [{question: long, options: [{label: '答'.repeat(150_000)}]}]}
  expect(await bridge.explain({ ...request, parts: cardParts(long + ' customerName: 私密值') })).toEqual(sensitive)
  expect(explainFetch).not.toHaveBeenCalled()
  explainFetch.mockResolvedValueOnce(Response.json({ usage: {total_tokens: 3}, output: [{content: [{type: 'output_text', text: '等待'}]}] }))
  expect(await bridge.explain({ ...request, parts })).toMatchObject({ ok: true })
  const input = JSON.parse(String(explainFetch.mock.lastCall![1].body)).input
  expect(JSON.parse(input.split('\n')[1]).length).toBeLessThanOrEqual(6000)
})

it('二审预留包含两倍输入字符数，加 600 个输出 tokens', async () => {
  const { bridge, request, explainFetch } = await hostFixture()
  const ask = (s: string) => bridge.explain({...request, parts: cardParts(s)})
  explainFetch.mockImplementationOnce(async (_url, options) => {
    const { instructions, input } = JSON.parse(String(options.body))
    const remaining = 600 + 2 * (instructions.length + input.length) - 1
    return Response.json({ usage: {total_tokens: 2_000_000 - remaining}, output: [{content: [{type: 'output_text', text: '等待'}]}] })
  })
  expect(await ask('一')).toMatchObject({ ok: true })
  expect(await ask('二')).toEqual({ ok: false, reason: 'budget' })
  expect(explainFetch).toHaveBeenCalledOnce()
})

it('主进程拒绝超过十二步、未知动作以及将自由文本装入计数和标记的请求', async () => {
  const {request, bridge, explainFetch} = await hostFixture()
  for (const change of [{sequence: Array(13).fill('read')}, {sequence: ['constructor']}, {sequence: ['/outside/a.txt']},
    {sequence: [{action: 'read'}]}, {lastFailed: 'private'}, {idleMinutes: 'private'}, {failureCount: 5}]) {
    expect(await bridge.explain({...request, kind: 'activity', parts: {...idle, ...change}})).toEqual({ok: false, reason: 'invalid'})
  }
  expect(explainFetch).not.toHaveBeenCalled()
})

it('二审读取解读密钥遵循 DSH_HOME', async () => {
  const { readCredentialRef } = await import('../../src/main/model-settings.ts')
  const home = await mkdtemp(join(tmpdir(), 'explain-key-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  vi.stubEnv('DSH_HOME', home)
  try {
    await writeFile(join(home, '.credentials.yaml'), JSON.stringify({version: 1, refs: {OPENAI_API_KEY: 'synthetic-override'}}), {mode: 0o600})
    expect(await readCredentialRef('OPENAI_API_KEY')).toBe('synthetic-override')
  } finally { vi.unstubAllEnvs() }
})

it('二审判敏覆盖资料和凭据键的所有拼写，键值可带转义引号', () => {
  const keys = ['customerName', 'customer_name', 'realName', 'fullName', 'full_name', 'receiver', 'recipient', 'contactName',
    'phone', 'mobile', 'tel', 'address', 'shippingAddress', 'shipping_address', 'billingAddress', 'idCard', 'id_card',
    '姓名', '收件人', '联系人', '地址', '收件地址', '住址', '联系电话', '手机号', '身份证号',
    'password', 'passwd', 'pwd', 'secret', 'secret_key', 'secret-key', 'api-key', 'token', 'access_key', 'access-token',
    'privateKey', 'client-secret', 'authorization', 'auth']
  for (const key of keys) {
    const sample = String.raw`{\"${key.toUpperCase()}\":\"资料甲 资料乙\"}`
    expect(isExplainSensitive(sample, []), key).toBe(true)
    expect(redactExplainText(sample), key).not.toMatch(/资料甲|资料乙/u)
  }
  expect(redactExplainText('address: Example Road')).not.toContain('Road')
  expect(isExplainSensitive('小明@example.cn', [])).toBe(true)
})

const boundaryCases: [string, string][] = [
  ['请确认书单，姓名：张三', '张三'], ['（收件地址：月亮市星光区彩虹路88号）', '彩虹路88号'],
  ['路由/auth-token?api_key=测试密钥', '测试密钥'], ['【密码：测试口令】', '测试口令'],
  ['params?customer_name=Acme&address=No1Road', 'Acme'], ['(phone: 88881234)', '88881234'],
  ['{"billing_address":"…"}', '…'], ['{"contact_name":"张三"}', '张三'], ['{"real_name":"李四"}', '李四'],
  ['{"customer-name":"Acme"}', 'Acme'], ['{"shipping-address":"123 Main St"}', '123 Main St'], ['{"id-card":"A123456"}', 'A123456'],
  ...Array.from('，；：（【、([;&?-/').map((mark): [string, string] => [mark + 'FULL-NAME: 资料甲', '资料甲']),
]
const quotedCases: [string, string][] = [
  ['password: "secret\nline2"', 'secret\nline2'], ['{"address": "月亮市星光区\n88号"}', '月亮市星光区\n88号'],
  ['{"api_key": "prod-key-9f8e7d6c', 'prod-key-9f8e7d6c'], ['{"customer_name": "张三', '张三'],
  ['password=\\secret123', '\\secret123'], ["pwd: '第一行\n第二行", '第一行\n第二行'],
  ['{\\"address\\":\\"资料甲\n资料乙', '资料甲\n资料乙'], ["{\\'pwd\\':\\'资料甲\n资料乙\\'}", '资料甲\n资料乙'],
  ['https://example.org/?address="月亮市星光区\n88号"', '月亮市星光区\n88号'],
  ['Authorization: "Basic abc\n私密行"', 'Basic abc\n私密行'],
]
it.each([...boundaryCases, ...quotedCases])('三审判敏与完整去敏 %s', (sample, value) => {
  expect(isExplainSensitive(sample, [])).toBe(true)
  const masked = redactExplainText(sample)
  expect(masked).toContain('[已隐藏]')
  for (const part of value.split('\n')) expect(masked).not.toContain(part)
  expect(masked).not.toContain('No1Road')
})
it.each(['rename: x', 'telephone: 123', 'prefixcustomerName: docs',
  'myauthorization: Basic abc', 'name: docs', 'contact: docs', 'token=""', "contact_name: ''", 'pwd=\\"\\"', "address=\\'\\'"])('三审完整键名和非空值 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(false)
  expect(redactExplainText(sample)).toBe(sample)
})
it('三审敏感样例不发请求', async () => {
  const { request, bridge, explainFetch } = await hostFixture()
  for (const [question] of [...boundaryCases, ...quotedCases]) {
    expect(await bridge.explain({ ...request, parts: cardParts(question) })).toEqual(sensitive)
  }
  expect(explainFetch).not.toHaveBeenCalled()
})

const reviewSecrets = ['DB_PASSWORD', 'POSTGRES_PASSWORD', 'JWT_SECRET', 'OPENAI_API_KEY', 'REFRESH_TOKEN', 'AWS_SECRET_ACCESS_KEY',
  'user_phone', 'customer_address', '账号1密码', '书单1姓名', '客户A收件人', 'Full Name', 'Customer Name', 'ID Card', 'API Key', 'Secret Key', 'Private Key']
it.each(reviewSecrets)('加审 1 凭据和资料键 %s', key => {
  const sample = key + '：私密值'
  expect(isExplainSensitive(sample, [])).toBe(true)
  expect(redactExplainText(sample)).not.toContain('私密值')
})
it.each(['访问localhost:8080', '连不上api.localhost:3000', '请看api.db.internal', '连接erp.prod.corp', '部署到app.stage.local'])('加审 2 内网主机 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(true)
  expect(redactExplainText(sample)).toContain('[已隐藏]')
})
it.each(['::1: connection refused', 'bind ::1: address already in use', 'fd00::1: timeout', 'connect fe80::1: failed'])('加审 3 IPv6 尾冒号 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(true)
  expect(redactExplainText(sample)).toContain('[已隐藏]: ')
})
it.each(['http://127.1:8080/', 'http://0x7f.1/', 'http://2130706433/', '连接 127.1'])('加审 4 非标准 IPv4 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(true)
  expect(redactExplainText(sample)).toContain('[已隐藏]')
})
it('加审 5 JWT 要求完整算法头，版本目录正常', () => {
  for (const text of ['explain-5.22.0', 'v1.2.3-beta.4', 'e30.e30.c2ln']) expect(isExplainSensitive(text, []), text).toBe(false)
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.e30.c2ln'
  expect(isExplainSensitive(jwt, [])).toBe(true)
  expect(redactExplainText(jwt)).toBe('[已隐藏]')
  expect(isExplainSensitive('trace.' + jwt, [])).toBe(true)
  expect(redactExplainText('trace.' + jwt)).toBe('trace.[已隐藏]')
})
const shortReply = () => Response.json({usage: {total_tokens: 9}, output: [{content: [{type: 'output_text', text: '已处理'}]}]})
it('incomplete 的部分输出按 usage 结算，重试不使用部分输出的缓存', async () => {
  const {bridge, request, settings, explainFetch} = await hostFixture()
  const partial = {status: 'incomplete', usage: {total_tokens: 17}, output: [{content: [{type: 'output_text', text: '未完成'}]}]}
  explainFetch.mockResolvedValueOnce(Response.json(partial)).mockResolvedValueOnce(shortReply())
  expect(await bridge.explain(request)).toEqual({ok: false, reason: 'invalid'})
  expect((await settings.get()).explain.monthTokens).toBe(17)
  expect(await bridge.explain(request)).toEqual({ok: true, cached: false, text: '已处理'})
  expect((await settings.get()).explain.monthTokens).toBe(26)
  expect(explainFetch).toHaveBeenCalledTimes(2)
})

it('明确拒绝且无用量时释放预留，合法用量优先结算，408 和 409 保留预留', async () => {
  const {bridge, request, home, settings, explainFetch} = await hostFixture()
  const disk = async () => JSON.parse(await readFile(join(home, 'monitor-explain.json'), 'utf8'))
  for (const [status, reason] of [[400, 'invalid'], [404, 'invalid'], [422, 'invalid'], [413, 'network'], [403, 'keyRejected'], [429, 'busy']] as const) {
    explainFetch.mockResolvedValueOnce(new Response('', {status}))
    expect(await bridge.explain(request)).toEqual({ok: false, reason})
    expect((await disk()).pending ?? []).toHaveLength(0)
    expect((await settings.get()).explain.monthTokens).toBe(0)
  }
  const interrupted = new ReadableStream({start(controller) { controller.error(new Error('模拟拒绝后断线')) }})
  explainFetch.mockResolvedValueOnce(new Response(interrupted, {status: 404}))
  expect(await bridge.explain(request)).toEqual({ok: false, reason: 'invalid'})
  expect((await disk()).pending ?? []).toHaveLength(0)
  explainFetch.mockResolvedValueOnce(Response.json({usage: {total_tokens: 23}}, {status: 422}))
  expect(await bridge.explain(request)).toEqual({ok: false, reason: 'invalid'})
  expect((await settings.get()).explain.monthTokens).toBe(23)
  for (const status of [408, 409]) {
    explainFetch.mockResolvedValueOnce(new Response('', {status}))
    expect(await bridge.explain(request)).toEqual({ok: false, reason: 'network'})
  }
  expect((await disk()).pending).toHaveLength(2)
})

it.each(['缺失', '损坏'])('合并文件的解读字段损坏且独立文件%s时可正常保存设置', async state => {
  const {home} = await hostFixture()
  const old = join(home, 'monitor-settings.json')
  const sidecar = join(home, 'monitor-explain.json')
  const legacy = '{"disabled":["approval"],"explain":{"enabled":"bad"}}'
  await writeFile(old, legacy)
  if (state === '缺失') await rm(sidecar)
  else await writeFile(sidecar, '损坏的独立文件')
  const next = await standaloneFixture(home)
  onTestFinished(next.dispose)
  const settings = next.bridge.settings!
  expect(await settings.get()).toMatchObject({settingsFileDamaged: true, disabled: ['approval'], explain: {enabled: false}})
  expect(await readFile(old, 'utf8')).toBe(legacy)
  expect((await readdir(home)).filter(name => name.includes('.broken-'))).toEqual([])
  await settings.setExplain(true)
  expect(await readFile(old, 'utf8')).toBe(legacy)
  await settings.set('error', false)
  expect((await settings.get()).settingsFileDamaged).toBeUndefined()
  expect(JSON.parse(await readFile(old, 'utf8'))).toEqual(['approval', 'error'])
  const backup = (await readdir(home)).find(name => name.startsWith('monitor-settings.json.broken-'))
  expect(await readFile(join(home, backup!), 'utf8')).toBe(legacy)
  expect(JSON.parse(await readFile(sidecar, 'utf8')).enabled).toBe(true)
})

it('加审 11 发送前预留落盘，断线重启仍占预算，成功只结算自己的预留', async () => {
  const {bridge, request, home, settings, explainFetch} = await hostFixture()
  const file = join(home, 'monitor-explain.json')
  const disk = async () => JSON.parse(await readFile(file, 'utf8'))
  let reserve = 0
  let before
  explainFetch.mockImplementationOnce(async (_url, options) => {
    const body = JSON.parse(String(options.body))
    reserve = (body.instructions.length + body.input.length) * 2 + 600
    before = await disk()
    throw new Error('测试断线')
  })
  expect(await bridge.explain(request)).toEqual({ok: false, reason: 'network'})
  expect(before?.pending).toEqual([{id: expect.any(String), at: expect.any(Number), tokens: reserve}])
  expect((await disk()).pending).toEqual(before.pending)
  expect((await settings.get()).explain.monthTokens).toBe(reserve)
  explainFetch.mockResolvedValueOnce(shortReply())
  expect(await bridge.explain(request)).toMatchObject({ok: true})
  expect(await disk()).toMatchObject({monthTokens: 9, pending: before.pending})
  await writeFile(file, JSON.stringify({...await disk(), monthLimit: 2 * reserve}))
  const next = await standaloneFixture(home)
  try {
    expect(await next.bridge.explain(request)).toEqual({ok: false, reason: 'budget'})
    expect(next.explainFetch).not.toHaveBeenCalled()
  } finally { next.dispose() }
})
it('加审 12 损坏的独立设置须备份并从旧文件恢复后才能改写旧文件', async () => {
  const {home, cwd, settings} = await hostFixture()
  const file = join(home, 'monitor-explain.json')
  const old = join(home, 'monitor-settings.json')
  const original = {...(await settings.get()).explain, projects: [cwd], monthTokens: 77, sensitiveWords: ['项目甲']}
  await writeFile(old, JSON.stringify({disabled: ['approval'], explain: original}))
  await writeFile(file, '{损坏')
  const next = await standaloneFixture(home)
  try {
    expect((await next.bridge.settings!.get()).explain).toEqual(original)
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject(original)
    expect(JSON.parse(await readFile(old, 'utf8'))).toEqual(['approval'])
    const backup = (await readdir(home)).find(name => name.startsWith('monitor-explain.json.broken-'))
    expect(await readFile(join(home, backup!), 'utf8')).toBe('{损坏')
  } finally { next.dispose() }
})

it.each(['备份', '写入独立文件', '读回', '改写旧文件'])('加审 12 迁移%s失败时旧文件原样保留，再启动可恢复', async failure => {
  const {home, settings} = await hostFixture()
  const sidecar = join(home, 'monitor-explain.json')
  const old = join(home, 'monitor-settings.json')
  const original = {...(await settings.get()).explain, sensitiveWords: ['合同'], monthTokens: 113}
  const legacy = JSON.stringify({disabled: ['approval'], explain: original})
  await writeFile(old, legacy)
  await writeFile(sidecar, '{损坏')
  let written = false
  const fail = () => { throw new Error('模拟迁移失败') }
  const broken = await standaloneFixture(home, undefined, {
    copyFileSync(src, dest, mode) {
      if (failure === '备份' && src === sidecar) fail()
      fs.copyFileSync(src, dest, mode)
    },
    renameSync(src, dest) {
      if ((failure === '写入独立文件' && dest === sidecar) || (failure === '改写旧文件' && dest === old)) fail()
      fs.renameSync(src, dest)
      if (dest === sidecar) written = true
    },
    readFileSync: ((...args: Parameters<typeof fs.readFileSync>) => {
      if (failure === '读回' && written && args[0] === sidecar) fail()
      return fs.readFileSync(...args)
    }) as typeof fs.readFileSync,
  })
  try {
    expect((await broken.bridge.settings!.get()).settingsFileDamaged).toBe(true)
    await expect(broken.bridge.settings!.set('approval', true)).rejects.toThrow()
    expect(await readFile(old, 'utf8')).toBe(legacy)
  } finally { broken.dispose() }
  const next = await standaloneFixture(home)
  try {
    expect((await next.bridge.settings!.get()).explain).toEqual(original)
    expect(JSON.parse(await readFile(old, 'utf8'))).toEqual(['approval'])
  } finally { next.dispose() }
})
