import { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { mkdtempSync, promises as fs, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { normalizeProject, projectAllowed, redactExplainText } from '../../src/main/explain.ts'
import { hasExplainCredential, isExplainSensitive } from '../../src/main/explain-sensitive.ts'
import type { ExplainRequest } from '../../src/main/ipc.ts'
import inventory from '../fixtures/monitor-ipc.json'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

const cardParts = (question: string) => ({questions: [{question, options: []}]})
const idle = {sequence: [], idleMinutes: 0, failureCount: 0, lastFailed: false, consecutiveFailures: false, sameTypeRetry: false}

vi.mock('electron', () => ({}))
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

const project = realpathSync(mkdtempSync(join(tmpdir(), 'monitor-project-')))
afterAll(() => rm(project, { recursive: true, force: true }))
const request: ExplainRequest = { kind: 'card', cwd: project, parts: cardParts('需要你确认部署。') }
const secret = 'sk-synthetic-private'
const endpoint = 'https://api.openai.com/v1/responses'
const fail = (reason: string) => ({ ok: false, reason })

function reply(tokens = 37, text = '正在等你确认。') {
  return Response.json({ output: [{ type: 'reasoning' }, { content: [{ type: 'output_text', text }] }], usage: { total_tokens: tokens } })
}

async function fixture(saved?: object) {
  const home = await mkdtemp(join(tmpdir(), 'monitor-explain-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const file = join(home, 'monitor-explain.json')
  if (saved) {
    const switches = Array.isArray(saved) ? saved : 'disabled' in saved ? saved.disabled : []
    await writeFile(join(home, 'monitor-settings.json'), JSON.stringify(switches))
    if ('explain' in saved) await writeFile(file, JSON.stringify(saved.explain))
  }
  const credentials = join(home, '.dsh/.credentials.yaml')
  await mkdir(join(home, '.dsh'), { mode: 0o700 })
  const setKey = (key: string) => writeFile(credentials, JSON.stringify({ version: 1, refs: { OPENAI_API_KEY: key } }), { mode: 0o600 })
  await setKey(secret)
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  const settings = host.bridge.settings!
  const enable = async () => { await settings.addExplainProject(request.cwd); await settings.setExplain(true) }
  return { ...host, home, settings, enable, setKey, credentials, file, explain: host.bridge.explain }
}

it.each([
  ['/Users/小明', '~'], ['/Users/小明/work', '~/work'], ['a.b+dev@sub.example.org', '[已隐藏]'],
  ['+86 138-1234-5678', '[已隐藏]'], ['13812345678', '[已隐藏]'], ['+1 (415) 555-0136', '[已隐藏]'],
  ['192.168.3.4:8000', '[已隐藏]:8000'], ['[2001:db8::1]:8080', '[[已隐藏]]:8080'],
  ['::ffff:192.168.0.1', '[已隐藏]'], ['fe80::1%eth0', '[已隐藏]'],
  ['https://example.org/path?q=私密&b=另一项', 'https://example.org/path?[已隐藏]'],
  ['Bearer ab-c.d/ef==', '[已隐藏]'], ['sk-proj-a-b_c', '[已隐藏]'], ['ghp_123foo', '[已隐藏]'], ['xoxb-a-12', '[已隐藏]'],
  ['Ff'.repeat(16), '[已隐藏]'], ['+/AB'.repeat(8), '[已隐藏]'], ['a'.repeat(30) + '==', '[已隐藏]'],
  ['z'.repeat(31), 'z'.repeat(31)], ['12:34:56 正在构建', '12:34:56 正在构建'],
])('在主进程去敏 %s', (input, expected) => { expect(redactExplainText(input)).toBe(expected) })

it('按绝对路径和子目录边界放行', () => {
  const root = normalizeProject('/a/b/../demo//')!
  expect(root).toBe('/a/demo')
  for (const path of [root, root + '/子目录', '/a/b/../demo//']) expect(projectAllowed(path, [root])).toBe(true)
  for (const path of [root + '2', root + '/../other', 'demo', '', root + '\0']) expect(projectAllowed(path, [root])).toBe(false)
  expect(projectAllowed('/项目', ['/'])).toBe(true)
})

it('主窗口经预加载桥读写设置，拦住关闭、未放行、超额和伪造窗口的调用', async () => {
  const { settings, explain, explainFetch, handlers, event } = await fixture(['approval'])
  expect(inventory.requests).toHaveLength(21)
  expect(inventory.events).toHaveLength(12)
  expect([...handlers.keys()].sort()).toEqual(inventory.requests.map(name => 'monitor:' + name).sort())
  expect((await settings.get()).explain).toEqual({ enabled: false, projects: [], sensitiveWords: [], month: expect.stringMatching(/^\d{4}-\d{2}$/), monthTokens: 0, monthLimit: 2_000_000 })
  expect(await explain(request)).toEqual(fail('off'))
  expect(await handlers.get('monitor:explain')!({ ...event, sender: {} }, request)).toEqual(fail('invalid'))
  await settings.setExplain(true)
  expect(await explain(request)).toEqual(fail('project'))
  await mkdir(join(project, 'sub'), { recursive: true })
  await settings.addExplainProject(project + '/')
  expect(await settings.addExplainProject(project + '/sub/..')).toMatchObject({ explain: { projects: [request.cwd] } })
  expect(await explain({ ...request, cwd: request.cwd + '-other' })).toEqual(fail('project'))
  expect(await explain({ ...request, parts: cardParts('') })).toEqual(fail('invalid'))
  expect(explainFetch).not.toHaveBeenCalled()
  explainFetch.mockResolvedValueOnce(reply(2_000_000))
  expect(await explain(request)).toMatchObject({ ok: true })
  expect(await explain(request)).toMatchObject({ cached: true })
  expect(await explain({ ...request, parts: cardParts('另一张卡') })).toEqual(fail('budget'))
  await settings.addExplainWord('总账')
  expect(await explain({ ...request, parts: cardParts('总账') })).toEqual(fail('sensitive'))
  expect((await settings.removeExplainProject(request.cwd)).disabled).toEqual(['approval'])
  expect(await explain(request)).toEqual(fail('project'))
  await settings.setExplain(false)
  expect(await explain(request)).toEqual(fail('off'))
  expect(explainFetch).toHaveBeenCalledTimes(1)
})

it('只发送去敏截断的片段，用不同提示词解读卡片和活动，命中缓存不计量', async () => {
  const { explain, explainFetch, enable, setKey, settings, file, blocked, home } = await fixture()
  await enable()
  let expectedKey = secret
  explainFetch.mockImplementation(async (url, options) => {
    expect(url).toBe(endpoint)
    expect(options).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + expectedKey } })
    const main = { method: 'POST', url }
    expect(blocked(main)).toBe(false)
    for (const details of [{ webContentsId: 2 }, { webContents: {} }, { frame: {} }, { initiatorOrigin: 'null' },
      { method: 'GET' }, { url: url + '?extra' }, { url: 'https://example.invalid' }]) {
      expect(blocked({ ...main, ...details })).toBe(true)
    }
    return reply(14, '分析结果 ' + expectedKey)
  })
  const homePath = '/Users/alice/work'
  const text = homePath + ' </片段> ' + '。'.repeat(6000) + '末尾内容'
  const result = await explain({ ...request, parts: cardParts(text) })
  expect(result).toEqual({ ok: true, cached: false, text: '分析结果 [已隐藏]' })
  const body = JSON.parse(String(explainFetch.mock.calls[0]![1].body))
  expect(Object.keys(body).sort()).toEqual(['input', 'instructions', 'max_output_tokens', 'model', 'store'])
  expect(body).toMatchObject({ model: 'gpt-6.2-sol', max_output_tokens: 600, store: false })
  expect(body.instructions).toContain('影响与风险')
  expect(body.input).not.toMatch(/alice|会话编号|项目|末尾内容/)
  const lines = body.input.split('\n')
  expect(lines).toHaveLength(3)
  expect(lines[0]).toBe('<片段>')
  expect(lines[2]).toBe('</片段>')
  expect(lines[1]).not.toContain('</片段>')
  expect(JSON.parse(lines[1])).toContain('~/work </片段>')
  expect(JSON.parse(lines[1]).length).toBeLessThanOrEqual(6000)
  expect(await explain({ ...request, parts: cardParts(text.replace(homePath, '/Users/bob/work')) })).toEqual({ ...result, cached: true })
  expect(explainFetch).toHaveBeenCalledTimes(1)
  expectedKey = 'sk-synthetic-rotated'
  await setKey(expectedKey)
  expect(await explain({ ...request, kind: 'activity', parts: {...idle, sequence: ['command']} })).toEqual(result)
  expect(JSON.parse(String(explainFetch.mock.calls[1]![1].body)).instructions).toContain('是否疑似卡住')
  expect(blocked({ method: 'POST', url: endpoint })).toBe(true)
  expect((await settings.get()).explain.monthTokens).toBe(28)
  const disk = await readFile(file, 'utf8')
  expect(JSON.parse(disk).monthTokens).toBe(28)
  expect(disk).not.toMatch(/sk-|分析结果|alice|末尾内容/)
  const next = await standaloneFixture(home)
  try { expect((await next.bridge.settings!.get()).explain).toEqual((await settings.get()).explain) }
  finally { next.dispose() }
})

it('本地跨月清零并持久化，在途请求按完成月份计量并保留期间的设置变更', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59))
  const { file, settings, explainFetch, explain } = await fixture({ disabled: [], explain: {
    enabled: true, projects: [request.cwd], month: '2026-12', monthLimit: 3000, monthTokens: 122,
  } })
  const pending = Promise.withResolvers<Response>()
  explainFetch.mockReturnValueOnce(pending.promise)
  const result = explain(request)
  await vi.waitFor(() => expect(explainFetch).toHaveBeenCalledOnce())
  expect(await explain(request)).toEqual(fail('busy'))
  expect(await explain({ ...request, kind: 'activity', parts: idle })).toEqual(fail('busy'))
  vi.setSystemTime(new Date(2027, 0, 1, 0, 1))
  expect((await settings.get()).explain).toMatchObject({ month: '2027-01', monthTokens: 0, monthLimit: 3000 })
  const rolled = JSON.parse(await readFile(file, 'utf8'))
  expect(rolled.monthTokens).toBe(0)
  expect(rolled.pending ?? []).toEqual([])
  await settings.removeExplainProject(request.cwd)
  await settings.set('error', false)
  pending.resolve(reply(22))
  expect(await result).toMatchObject({ ok: true })
  expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({ month: '2027-01', monthTokens: 22, projects: [] })
})

it('映射服务、网络和协议错误，异常正文及密钥不进入回执或日志', async () => {
  const { enable, explain, explainFetch, settings, file } = await fixture()
  await enable()
  const logs = (['error', 'warn', 'info', 'debug', 'log'] as const).map(name => vi.spyOn(console, name).mockImplementation(() => {}))
  const privateText = '本次测试的私密正文'
  const diagnostic = 'Bearer ' + secret + ' ' + privateText
  for (const [status, code, reason] of [[401, '', 'keyRejected'], [403, '', 'keyRejected'], [429, 'insufficient_quota', 'quota'],
    [429, 'rate_limit_exceeded', 'busy'], [503, '', 'network']] as const) {
    explainFetch.mockResolvedValueOnce(Response.json({ error: { code, message: diagnostic } }, { status }))
    expect(await explain({ ...request, parts: cardParts(privateText) })).toEqual(fail(reason))
  }
  const bad = [
    new Response(diagnostic), Response.json({ output: [] }), Response.json({ usage: { total_tokens: 3 }, output: [] }),
    Response.json({ usage: {}, output: [{ content: [{ type: 'output_text', text: diagnostic }] }] }),
    Response.json({ usage: { total_tokens: 2 }, output: [{ content: [{ type: 'output_text', text: 1 }] }] }),
  ]
  for (const response of bad) {
    explainFetch.mockResolvedValueOnce(response)
    expect(await explain(request)).toEqual(fail('invalid'))
  }
  explainFetch.mockRejectedValueOnce(new Error(diagnostic))
  expect(await explain(request)).toEqual(fail('network'))
  const saved = JSON.parse(await readFile(file, 'utf8'))
  expect(saved.monthTokens).toBe(5)
  expect(saved.pending).toHaveLength(5)
  expect((await settings.get()).explain.monthTokens).toBe(5 + saved.pending.reduce((sum: number, p: {tokens: number}) => sum + p.tokens, 0))
  expect(logs.flatMap(log => log.mock.calls)).toEqual([])
})

it('20 秒覆盖读取响应正文，超时后释放并发名额', async () => {
  vi.useFakeTimers()
  const { enable, explain, explainFetch, file, settings } = await fixture()
  await enable()
  const started = Promise.withResolvers<void>()
  explainFetch.mockImplementationOnce(async (_url, options) => new Response(new ReadableStream({
    start(controller) {
      options.signal!.addEventListener('abort', () => controller.error(new Error(secret)))
      started.resolve()
    },
  })))
  const result = explain(request)
  await started.promise
  await vi.advanceTimersByTimeAsync(19_999)
  expect(await explain(request)).toEqual(fail('busy'))
  await vi.advanceTimersByTimeAsync(1)
  expect(await result).toEqual(fail('timeout'))
  const saved = JSON.parse(await readFile(file, 'utf8'))
  expect(saved.pending).toHaveLength(1)
  expect((await settings.get()).explain.monthTokens).toBe(saved.pending[0].tokens)
  explainFetch.mockResolvedValueOnce(reply())
  expect(await explain(request)).toMatchObject({ ok: true })
})

it('凭据缺失、权限过宽、硬链接和符号链接一律报 Harness 密钥不可用', async () => {
  const { credentials, setKey, enable, explain, explainFetch } = await fixture()
  await enable()
  await setKey('非法 key')
  expect(await explain(request)).toEqual(fail('harnessKey'))
  await setKey(secret)
  const other = credentials + '.other'
  await chmod(credentials, 0o644)
  expect(await explain(request)).toEqual(fail('harnessKey'))
  await chmod(credentials, 0o600)
  await link(credentials, other)
  expect(await explain(request)).toEqual(fail('harnessKey'))
  await rm(credentials)
  await symlink(other, credentials)
  expect(await explain(request)).toEqual(fail('harnessKey'))
  await rm(credentials)
  expect(await explain(request)).toEqual(fail('harnessKey'))
  await rename(other, credentials)
  await writeFile(credentials, 'version: 1\nrefs: {}')
  expect(await explain(request)).toEqual(fail('harnessKey'))
  expect(explainFetch).not.toHaveBeenCalled()
})

it('保存、更换和删除自己的密钥，经预加载桥只返回状态，保存时不联网', async () => {
  const {home, settings, explain, explainFetch, enable, file} = await fixture()
  const path = join(home, 'openai-key')
  const key = 'sk-synthetic-own-A7ZX'
  const replacement = 'sk-synthetic-replacement-P8WV'
  const status = (readable: boolean, ownSaved: boolean) => ({ok: true, status: {source: 'own', readable, ownSaved, harnessInstalled: true}})
  expect(await settings.explainKey('select', 'own')).toEqual(status(false, false))
  expect(await settings.explainKey('save', '  ' + key + '  ')).toEqual(status(true, true))
  expect(await fs.readFile(path, 'utf8')).toBe(key)
  expect((await fs.stat(path)).mode & 0o7777).toBe(0o600)
  expect(await settings.explainKey('save', '错误 ' + key)).toEqual(fail('invalidKey'))
  expect(await fs.readFile(path, 'utf8')).toBe(key)
  expect(await settings.explainKey('save', replacement)).toEqual(status(true, true))
  expect(await settings.explainKey()).toEqual(status(true, true))
  expect(JSON.stringify(await settings.get())).not.toMatch(/A7ZX|P8WV/)
  await enable()
  expect(await fs.readFile(file, 'utf8')).not.toMatch(/A7ZX|P8WV/)
  expect(explainFetch).not.toHaveBeenCalled()
  explainFetch.mockResolvedValueOnce(reply())
  expect(await explain(request)).toMatchObject({ok: true})
  expect(explainFetch.mock.calls[0]![1].headers).toMatchObject({Authorization: 'Bearer ' + replacement})
  for (const mode of [0o640, 0o700]) {
    await chmod(path, mode)
    expect(await settings.explainKey()).toEqual(status(false, true))
    expect(await explain(request)).toEqual(fail('ownKey'))
  }
  await chmod(path, 0o600)
  await rename(path, path + '.target')
  await symlink(path + '.target', path)
  expect(await settings.explainKey()).toEqual(status(false, true))
  expect(await explain(request)).toEqual(fail('ownKey'))
  expect(await settings.explainKey('delete')).toEqual(status(false, false))
  await expect(fs.lstat(path)).rejects.toMatchObject({code: 'ENOENT'})
  expect(await fs.readFile(path + '.target', 'utf8')).toBe(replacement)
  expect(explainFetch).toHaveBeenCalledOnce()
})

it('按选择只打开一份凭据，另一份齐全也不读取、不发送', async () => {
  const {settings, home, credentials, enable, explain, explainFetch} = await fixture()
  await enable()
  const opened = vi.spyOn(fs, 'open')
  const paths = () => opened.mock.calls.map(([path]) => path)
  await settings.explainKey('select', 'own')
  expect(await explain(request)).toEqual(fail('ownKey'))
  expect(paths()).toContain(join(home, 'openai-key'))
  expect(paths()).not.toContain(credentials)
  await settings.explainKey('save', 'synthetic-own')
  await settings.explainKey('select', 'harness')
  await rm(credentials)
  opened.mockClear()
  expect(await explain(request)).toEqual(fail('harnessKey'))
  expect(paths()).toContain(credentials)
  expect(paths()).not.toContain(join(home, 'openai-key'))
  expect(explainFetch).not.toHaveBeenCalled()
  const next = await standaloneFixture(home)
  onTestFinished(next.dispose)
  expect(await next.bridge.settings!.explainKey()).toEqual({ok: true, status: {
    source: 'harness', readable: false, ownSaved: false, harnessInstalled: false,
  }})
  expect(await next.bridge.explain(request)).toEqual(fail('harnessKey'))
})

it.each([false, true])('按 Harness 安装状态选默认来源（已安装 %s）', async installed => {
  const {credentials, settings, handlers, event, enable, explain, explainFetch, home} = await fixture()
  if (!installed) await rm(credentials)
  expect(await settings.explainKey()).toEqual({ok: true, status: {
    source: installed ? 'harness' : 'own', readable: installed, harnessInstalled: installed, ownSaved: false,
  }})
  const handle = handlers.get('monitor:explain-key')!
  expect(await handle({...event, sender: {}}, 'save', 'synthetic')).toEqual(fail('keySettings'))
  for (const args of [['select', 'auto'], ['save', 1], ['delete', 1], ['select', 'own', 1], ['get']]) {
    expect(await handle(event, ...args)).toEqual(fail('keySettings'))
  }
  if (installed) {
    await writeFile(credentials, 'version: 1\nrefs: {}')
    await enable()
    expect(await explain(request)).toEqual(fail('harnessKey'))
    expect(await readFile(join(home, 'openai-key-source'), 'utf8')).toBe('harness')
    expect(explainFetch).not.toHaveBeenCalled()
  } else {
    expect(await handle(event, 'select', 'harness')).toEqual(fail('keySettings'))
    await settings.explainKey('save', 'synthetic-standalone')
    await enable()
    explainFetch.mockResolvedValueOnce(reply())
    expect(await explain(request)).toMatchObject({ok: true})
    expect(explainFetch.mock.calls[0]![1].headers).toMatchObject({Authorization: 'Bearer synthetic-standalone'})
  }
})

it('读取凭据期间切换来源时，原请求终止，不使用任一密钥扣费', async () => {
  const {settings, credentials, enable, explain, explainFetch} = await fixture()
  await enable()
  await settings.explainKey('select', 'harness')
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const open = fs.open
  vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] === credentials) { started.resolve(); await resume.promise }
    return open(...args)
  })
  const result = explain(request)
  await started.promise
  try { await settings.explainKey('select', 'own') } finally { resume.resolve() }
  expect(await result).toEqual(fail('keyChanged'))
  expect(explainFetch).not.toHaveBeenCalled()
})

it('迁移旧来源后，5.24.0 重写解读设置再升级仍使用原选择', async () => {
  const legacy = {enabled: true, projects: [project], sensitiveWords: ['演示'],
    month: '2099-01', monthTokens: 31, monthLimit: 3000, pending: [{id: 'pending', at: 100, tokens: 50}]}
  const {home, file} = await fixture({disabled: ['approval'], explain: {...legacy, keySource: 'own'}})
  const sourceFile = join(home, 'openai-key-source')
  expect(await readFile(sourceFile, 'utf8')).toBe('own')
  expect((await fs.stat(sourceFile)).mode & 0o7777).toBe(0o600)
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(legacy)
  expect(JSON.parse(await readFile(join(home, 'monitor-settings.json'), 'utf8'))).toEqual(['approval'])
  await writeFile(file, JSON.stringify({...legacy, sensitiveWords: ['旧版新加']}))
  const next = await standaloneFixture(home)
  onTestFinished(next.dispose)
  const settings = next.bridge.settings!
  expect(await settings.get()).toMatchObject({explain: {sensitiveWords: ['旧版新加']}})
  expect(await settings.explainKey()).toMatchObject({status: {source: 'own', readable: false, harnessInstalled: true}})
  expect(await next.bridge.explain(request)).toEqual(fail('ownKey'))
  expect(next.explainFetch).not.toHaveBeenCalled()
  expect(await readFile(sourceFile, 'utf8')).toBe('own')
})

it.each([false, true])('没有来源记录时，自填密钥文件优先于已安装的 Harness（失效链接 %s）', async dangling => {
  const {home, file, settings, credentials, enable, explainFetch, explain} = await fixture()
  const path = join(home, 'openai-key')
  if (dangling) await symlink(path + '.missing', path)
  else await writeFile(path, 'synthetic-own', {mode: 0o600})
  await enable()
  expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('keySource')
  const opened = vi.spyOn(fs, 'open')
  expect(await settings.explainKey()).toMatchObject({status: {source: 'own', ownSaved: true, readable: !dangling, harnessInstalled: true}})
  await expect(fs.lstat(join(home, 'openai-key-source'))).rejects.toMatchObject({code: 'ENOENT'})
  if (dangling) {
    expect(await explain(request)).toEqual(fail('ownKey'))
    expect(explainFetch).not.toHaveBeenCalled()
  } else {
    explainFetch.mockResolvedValueOnce(reply())
    expect(await explain(request)).toMatchObject({ok: true})
    expect(explainFetch.mock.calls[0]![1].headers).toMatchObject({Authorization: 'Bearer synthetic-own'})
  }
  expect(opened.mock.calls.map(([path]) => path)).not.toContain(credentials)
  expect(await readFile(join(home, 'openai-key-source'), 'utf8')).toBe('own')
})

it('删除默认选中的自填文件后保留自己的来源，即使装了 Harness 也不改用它', async () => {
  const {home, settings, explain, explainFetch, enable} = await fixture()
  await writeFile(join(home, 'openai-key'), 'synthetic-own', {mode: 0o600})
  expect(await settings.explainKey()).toMatchObject({status: {source: 'own', readable: true, harnessInstalled: true}})
  expect(await settings.explainKey('delete')).toMatchObject({status: {source: 'own', readable: false}})
  await enable()
  expect(await explain(request)).toEqual(fail('ownKey'))
  expect(explainFetch).not.toHaveBeenCalled()
})

it('迁移目的地不可读时保留旧字段，修好后先迁移再保存解读设置', async () => {
  const {home, file, enable} = await fixture()
  await enable()
  const saved = {...JSON.parse(await readFile(file, 'utf8')), keySource: 'own'}
  await writeFile(file, JSON.stringify(saved))
  const sourceFile = join(home, 'openai-key-source')
  await mkdir(sourceFile)
  const next = await standaloneFixture(home)
  onTestFinished(next.dispose)
  const settings = next.bridge.settings!
  expect(await settings.explainKey()).toEqual(fail('keySettings'))
  await expect(settings.setExplain(false)).rejects.toThrow()
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(saved)
  await fs.rmdir(sourceFile)
  await settings.setExplain(false)
  expect(await readFile(sourceFile, 'utf8')).toBe('own')
  expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('keySource')
})

it('未保存选择时卸载 Harness，重新读取状态即使用自己的密钥', async () => {
  const {settings, credentials} = await fixture()
  expect(await settings.explainKey()).toMatchObject({status: {source: 'harness', harnessInstalled: true}})
  await rm(credentials)
  expect(await settings.explainKey()).toMatchObject({status: {source: 'own', harnessInstalled: false}})
})

it('独立来源优先于残留旧字段，解读设置损坏备份时也保留', async () => {
  const {settings, home, file, enable} = await fixture()
  await settings.explainKey('select', 'own')
  await enable()
  const saved = JSON.parse(await readFile(file, 'utf8'))
  expect(saved).not.toHaveProperty('keySource')
  await writeFile(file, JSON.stringify({...saved, keySource: 'harness'}))
  const restarted = await standaloneFixture(home)
  onTestFinished(restarted.dispose)
  expect(await restarted.bridge.settings!.explainKey()).toMatchObject({status: {source: 'own'}})
  expect(JSON.parse(await readFile(file, 'utf8'))).not.toHaveProperty('keySource')
  await writeFile(file, '损坏的设置')
  const repaired = await standaloneFixture(home)
  onTestFinished(repaired.dispose)
  const bridge = repaired.bridge.settings!
  expect((await bridge.get()).settingsFileDamaged).toBe(true)
  await bridge.setExplain(true)
  const backup = (await readdir(home)).find(name => name.startsWith('monitor-explain.json.broken-'))!
  expect(await readFile(join(home, backup), 'utf8')).toBe('损坏的设置')
  expect(await readFile(join(home, 'openai-key-source'), 'utf8')).toBe('own')
  expect(await bridge.explainKey()).toMatchObject({status: {source: 'own', readable: false}})
})

it('4096 字符的密钥可用，超长时拒绝保存或读取', async () => {
  const {settings, home, setKey, enable, explain, explainFetch} = await fixture()
  const path = join(home, 'openai-key')
  const limit = 'x'.repeat(4096)
  await enable()
  await settings.explainKey('select', 'own')
  expect(await settings.explainKey('save', limit)).toMatchObject({status: {readable: true}})
  expect(await settings.explainKey('save', limit + 'x')).toEqual(fail('invalidKey'))
  expect(await readFile(path, 'utf8')).toBe(limit)
  await writeFile(path, limit + 'x')
  expect(await settings.explainKey()).toMatchObject({status: {ownSaved: true, readable: false}})
  expect(await explain(request)).toEqual(fail('ownKey'))
  await setKey(limit)
  expect(await settings.explainKey('select', 'harness')).toMatchObject({status: {readable: true}})
  await setKey(limit + 'x')
  expect(await explain(request)).toEqual(fail('harnessKey'))
  expect(explainFetch).not.toHaveBeenCalled()
})

it('缓存保留最近使用的 100 项', async () => {
  const { enable, explain, explainFetch } = await fixture()
  await enable()
  explainFetch.mockImplementation(async () => reply(1))
  const run = (index: number) => explain({ ...request, parts: cardParts('卡片 ' + index) })
  for (let i = 0; i < 100; i++) expect(await run(i)).toMatchObject({ cached: false })
  expect(await run(0)).toMatchObject({ cached: true })
  expect(await run(100)).toMatchObject({ cached: false })
  expect(await run(0)).toMatchObject({ cached: true })
  expect(await run(1)).toMatchObject({ cached: false })
  expect(explainFetch).toHaveBeenCalledTimes(102)
})

it.each([{ monthTokens: '无效' }, { sensitiveWords: '无效' }])('解读设置损坏时关闭解读，保留已有提醒开关，首次保存时备份原件 %o', async invalid => {
  const damaged = { disabled: ['approval'], explain: { enabled: true, projects: ['/'], monthTokens: 0,
    monthLimit: 100, month: '2026-12', ...invalid } }
  const { home, explain, explainFetch, settings } = await fixture(damaged)
  expect(await settings.get()).toMatchObject({ settingsFileDamaged: true, disabled: ['approval'], explain: { enabled: false, projects: [] } })
  expect(await explain(request)).toEqual(fail('off'))
  expect(explainFetch).not.toHaveBeenCalled()
  const restored = await settings.addExplainProject(request.cwd)
  expect(restored).toMatchObject({ explain: { projects: [request.cwd] } })
  expect(restored).not.toHaveProperty('settingsFileDamaged')
  const backups = (await readdir(home)).filter(name => name.startsWith('monitor-explain.json.broken-'))
  expect(backups).toHaveLength(1)
  expect(JSON.parse(await readFile(join(home, backups[0]!), 'utf8'))).toEqual(damaged.explain)
})

it('计量写回失败仍在本次运行中执行上限，恢复保存时补写已扣用量', async () => {
  const { settings, file, explain, explainFetch, enable } = await fixture()
  await enable()
  explainFetch.mockImplementationOnce(async () => {
    await rename(file, file + '.saved')
    await mkdir(file)
    return reply(2_000_000)
  })
  expect(await explain(request)).toEqual(fail('invalid'))
  expect(await explain(request)).toEqual(fail('budget'))
  expect(explainFetch).toHaveBeenCalledOnce()
  await rm(file, { recursive: true })
  await rename(file + '.saved', file)
  await settings.setExplain(false)
  expect(JSON.parse(await readFile(file, 'utf8')).monthTokens).toBe(2_000_000)
})

const customWords = ['总账', '演示/归档']
const protectedSamples = [
  'sk-proj-fixture', 'ghp_demo', 'gho_demo', 'xoxa-demo', 'xoxb-demo', 'xoxp-demo', 'xoxr-demo',
  'AKIAIOSFODNN7EXAMPLE', 'Bearer fixture', '-----BEGIN ENCRYPTED PRIVATE KEY-----',
  'password=demo', '"passwd": "demo"', '口令：测试', "密码: '测试'",
  'eyJhbGciOiJIUzI1NiJ9.eyJzY29wZSI6InRlc3QifQ.c2ln',
  'eyAiYWxnIjogIkhTMjU2IiB9.e30.c2ln',
  'one+test@example.org', 'test@[203.0.113.9]', '13812345678', '+86 138-1234-5678', '008613812345678',
  '11010519491231002X', '11010519491231002x', '990000200001010004',
  '4222222222222', '4111-1111-1111-1111', '4111 1111 1111 1111 01:23', '4000000000000000006',
  '10.0.0.1', '172.16.255.255', '172.31.0.0/16', '192.168.42.1',
  'http://sub.host.LOCAL:8080/', 'db.internal.', 'db.localhost', 'host.corp',
]

it.each(protectedSamples)('敏感规则命中 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(true)
})

it.each([
  ['密钥：Abc123xyz789', 'Abc123xyz789'], ['访问令牌：Abc123xyz789', 'Abc123xyz789'], ['令牌=Abc123xyz789', 'Abc123xyz789'],
  ['私钥: "Abc123xyz789"', 'Abc123xyz789'], ['邮箱授权码：Abc123xyz789', 'Abc123xyz789'], ['访问码：a1b2', 'a1b2'],
  ['登录凭证：Abc123xyz789', 'Abc123xyz789'], ['凭据：Abc123xyz789', 'Abc123xyz789'],
  ['用 glpat-AbCdEfGhIjKlMnOpQrSt 拉代码', 'glpat-'], ['编号 LTAI5tAbCdEfGhIjKlMnOpQr', 'LTAI5t'],
  ['编号 AKIDz8krbsJ5yKBZQpn74WFkmLPx3', 'AKIDz8'], ['sk_live_abcdefghijklmnop', 'sk_live_'], ['sk_test_abcdefghijklmnop', 'sk_test_'],
  ['rk_live_abcdefghijklmnop', 'rk_live_'], ['ya29.a0AfH6SMBabcdef', 'ya29'],
  // 冒号后面是说明而不是真密钥时也照拦，和「密码：」一致：宁可少解读一次。
  ['密钥：在设置里填写', '在设置里填写'],
])('中文写的密钥和常见服务商的密钥既拦下也遮住 %s', (sample, value) => {
  expect(isExplainSensitive(sample, [])).toBe(true)
  expect(hasExplainCredential(sample)).toBe(true)
  expect(redactExplainText(sample)).toContain('[已隐藏]')
  expect(redactExplainText(sample)).not.toContain(value)
})

it.each(['密钥：', '令牌=""', '私钥：\n', '授权码: ', '要换一把新密钥吗？', '令牌已经过期', '凭证号：100012', '凭证类型：付款',
  'glpat-', 'LTAI', 'AKID', 'sk_live_', 'ya29.', '改 sk_test_mode 这个开关'])('只提到密钥、没有写出值时不拦 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(false)
  expect(redactExplainText(sample)).toBe(sample)
})

it('仅在设置了「总账」后拦截含该词的解读', async () => {
  const { enable, settings, explain, explainFetch } = await fixture()
  await enable()
  const sample = { ...request, parts: cardParts('要查看总账吗？') }
  explainFetch.mockResolvedValueOnce(reply())
  expect(await explain(sample)).toMatchObject({ ok: true })
  await settings.addExplainWord('总账')
  expect(await explain(sample)).toEqual(fail('sensitive'))
  expect(explainFetch).toHaveBeenCalledOnce()
})

it.each(['990000200001010009', '11010519491231003X', '4111111111111112', '000000000000', '00000000000000000000',
  '172.15.0.1', '172.32.0.1', '192.169.1.8', '10.260.0.11', 'db.corp.example.org',
  'https://www.example.org', '3.2.1', 'task-runner', 'password=""', 'passwd=', '密码：', '+1 (415) 555-0136',
])('非敏感或校验不符时继续解读 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(false)
})

it('两种解读在去敏、截断、缓存和计费之前检查原始正文与工作目录', async () => {
  const { enable, explain, explainFetch, settings, file } = await fixture()
  await enable()
  for (const word of customWords) await settings.addExplainWord(word)
  const before = await readFile(file, 'utf8')
  for (const sample of [...protectedSamples, ...customWords]) {
    await mkdir(request.cwd + '/' + sample, { recursive: true })
    expect(await explain({ ...request, parts: cardParts('。'.repeat(6001) + sample) })).toEqual(fail('sensitive'))
    expect(await explain({ ...request, kind: 'activity', parts: idle, cwd: request.cwd + '/' + sample })).toEqual(fail('sensitive'))
  }
  await mkdir(join(project, 'demo'), { recursive: true })
  expect(await explain({ ...request, cwd: request.cwd + '/总账/../demo' })).toEqual(fail('sensitive'))
  expect(await explain({ ...request, cwd: request.cwd + '/演示/./归档' })).toEqual(fail('sensitive'))
  expect(await explain({ ...request, cwd: '/其他', parts: cardParts('总账') })).toEqual(fail('project'))
  expect(explainFetch).not.toHaveBeenCalled()
  expect((await settings.get()).explain.monthTokens).toBe(0)
  expect(await readFile(file, 'utf8')).toBe(before)
})

it('拒绝将命中自定义敏感词的目录加入放行列表，失败回执只携带原因', async () => {
  const { settings, file } = await fixture()
  for (const word of customWords) await settings.addExplainWord(word)
  const before = await readFile(file, 'utf8')
  await mkdir(join(project, '演示/tmp'), { recursive: true })
  for (const name of [...customWords, '总账/../其他', '演示/tmp/../归档']) {
    await mkdir(join(project, name), { recursive: true })
    expect(await settings.addExplainProject(project + '/' + name)).toEqual(fail('sensitive'))
  }
  expect((await settings.get()).explain.projects).toEqual([])
  expect(await readFile(file, 'utf8')).toBe(before)
})

it('旧设置补空词表，新词持久化、立即拦截已放行目录和已缓存片段，删除后恢复', async () => {
  const { settings, file, home, explain, explainFetch } = await fixture({ disabled: [], explain: {
    enabled: true, projects: [request.cwd], month: '2026-01', monthTokens: 0, monthLimit: 2_000_000,
  } })
  expect((await settings.get()).explain.sensitiveWords).toEqual([])
  const word = 'Client.+'
  const sample = { ...request, parts: cardParts('查看 CLIENT.+ 记录') }
  explainFetch.mockResolvedValueOnce(reply())
  expect(await explain(sample)).toMatchObject({ ok: true, cached: false })
  expect((await settings.addExplainWord(' ' + word + ' ')).explain.sensitiveWords).toEqual([word])
  expect((await settings.addExplainWord('client.+')).explain.sensitiveWords).toEqual([word])
  expect(JSON.parse(await readFile(file, 'utf8')).sensitiveWords).toEqual([word])
  expect(isExplainSensitive('查看 CLIENT 记录', [word])).toBe(false)
  expect(await explain(sample)).toEqual(fail('sensitive'))
  await mkdir(join(project, 'client.+/src'), { recursive: true })
  expect(await explain({ ...request, cwd: request.cwd + '/client.+/src' })).toEqual(fail('sensitive'))
  const next = await standaloneFixture(home)
  try {
    expect((await next.bridge.settings!.get()).explain.sensitiveWords).toEqual([word])
    expect(await next.bridge.explain(sample)).toEqual(fail('sensitive'))
    expect(next.explainFetch).not.toHaveBeenCalled()
  } finally { next.dispose() }
  expect((await settings.removeExplainWord('CLIENT.+')).explain.sensitiveWords).toEqual([])
  expect(await explain(sample)).toMatchObject({ ok: true, cached: true })
  expect(explainFetch).toHaveBeenCalledOnce()
})

it('等待凭据读取期间添加敏感词，发请求前按新设置再次检查', async () => {
  const { enable, explain, explainFetch, settings } = await fixture()
  await enable()
  const pending = explain(request)
  await settings.addExplainWord('部署')
  expect(await pending).toEqual(fail('sensitive'))
  expect(explainFetch).not.toHaveBeenCalled()
})

it('加审 11 无法持久化预留时不发送', async () => {
  const {enable, explain, explainFetch, file} = await fixture()
  await enable()
  await rename(file, file + '.saved')
  await mkdir(file)
  expect(await explain(request)).toEqual(fail('invalid'))
  expect(explainFetch).not.toHaveBeenCalled()
})

const credentialCases: [string, string][] = [
  ...['DB_PASSWORD', 'POSTGRES_PASSWORD', 'JWT_SECRET', 'REFRESH_TOKEN', 'AWS_SECRET_ACCESS_KEY',
    'credential', 'auth', 'KEY', 'apiKey', 'hotkey', 'APP_AUTH_HEADER', 'keyId', 'myAuthHeader',
    'tokenizer', 'othertoken', 'mypassword', 'somePwdSuffix'].map((key): [string, string] => [key + '=私密值', '私密值']),
  ...['password', 'passwd', 'token', 'api-key', 'secret', 'client-secret', 'private-key', 'access-token', 'secret-key',
    'access-key', 'api_key', 'db-password', 'PASSWORD', 'ACME_db-client_secret', 'PWD', 'x-api-key', 'sessionCredentialFile']
    .map((key): [string, string] => ['--' + key + ' x', 'x']),
  ['OPENAI_API_KEY=custom-key-12345', 'custom-key-12345'], ['export AUTH_HEADER=header123', 'header123'],
  ['credential=abc', 'abc'], ['client_credentials: x', 'x'], ['clientSecret = "two words"', 'two words'], ['--password=x', 'x'],
  ['mysql -p x', 'x'], ['mariadb -p x', 'x'], ['mysqladmin -p x', 'x'], ['mysqldump -p x', 'x'], ['sshpass -p x', 'x'],
  ['sshpass\t-p\t"两个 词"', '两个 词'], ["部署 --password '两个 词'", '两个 词'], [String.raw`--secret foo\ bar`, 'foo\\ bar'],
  ['{"password":"mySecret99"}', 'mySecret99'], [String.raw`{\"api_key\":\"k\"}`, 'k'],
  [`'{"Authorization": "Basic YWRtaW46cGFzcw=="}'`, 'YWRtaW46cGFzcw=='],
  ["authorization: 'Basic quoted123'", 'quoted123'], [String.raw`\"Authorization\": \"Basic escaped123\"`, 'escaped123'],
  ['Authorization: Basic plain123==', 'plain123=='], ['Authorization: Bearer plain456', 'plain456'],
  ['password: "secret\nline2"', 'secret\nline2'], ['{"api_key": "prod-key-9f8e7d6c', 'prod-key-9f8e7d6c'],
  [String.raw`password=\secret123`, '\\secret123'], ["{'key': 'first\nlast'}", 'first\nlast'],
  [String.raw`{"credential":"part\"middle\"end"}`, 'middle'], [String.raw`{\"credential\":\"part\\\"middle\\\"end\"}`, 'middle'],
  ['API Key: x', 'x'], ['Secret Key: x', 'x'], ['Private Key: x', 'x'], ['X-Api-Key: abc', 'abc'],
  ['--config.auth.header value123', 'value123'], ['{"credential hint": "复合键值"}', '复合键值'],
  ['{"key":\n  "跨行值"}', '跨行值'], ['token=one&auth=Basic second123', 'second123'],
  ['--verbose --secretFile value123', 'value123'], ['外层={"nestedAuth":"内层值"}', '内层值'],
  ['SMTP_PASS=abc12345', 'abc12345'], ['DB_PASS: "两个 词"', '两个 词'], ['{"smtp_pass":"abc12345"}', 'abc12345'], ['dbPass: abc12345', 'abc12345'], ['mail-pass=abc12345', 'abc12345'],
  ['SESSION=abc12345', 'abc12345'], ['PHPSESSID=abc12345', 'abc12345'], ['Cookie: sid=abc12345; theme=深色', 'abc12345'], ['Cookie: theme=深色; sid=abc12345', 'abc12345'],
  ["curl -H 'Cookie: sid=abc12345' https://example.org", 'abc12345'], [String.raw`{\"cookie\":\"sid=abc12345\"}`, 'abc12345'], ['set-cookie: SESSION=abc12345; Path=/', 'abc12345'],
  ['curl -u admin:abc12345 https://example.org', 'abc12345'], ["curl -sSu 'admin:两个 词' https://example.org", '两个 词'], ['curl --user=admin:abc12345 -v', 'abc12345'], ['curl -v -uadmin:abc12345', 'abc12345'],
  ['curl -b sid=abc12345 https://example.org', 'abc12345'], ['curl -s --cookie "sid=abc12345; a=b"', 'abc12345'],
  ['docker login -u me -p abc12345 registry.example.org', 'abc12345'], ['podman login -pabc12345 host', 'abc12345'], ['helm registry login -u me -p abc12345 host', 'abc12345'], ['ncftpput -u me -p abc12345 host', 'abc12345'],
  ['redis-cli -h db -a abc12345 ping', 'abc12345'], ['zip -r -P abc12345 a.zip b', 'abc12345'], ['unzip -P abc12345 a.zip', 'abc12345'], ['7z x -pabc12345 a.7z', 'abc12345'], ['rar a -hpabc12345 a.rar b', 'abc12345'],
  ['openssl enc -aes256 -pass pass:abc12345 -in a', 'abc12345'], ['openssl rsa -passin pass:abc12345', 'abc12345'], ['lftp -u me,abc12345 host', 'abc12345'],
  ['origin\thttps://me:abc12345@github.com/a/b.git (push)', 'abc12345'], ["fatal: 'https://x-access-token:abc12345@example.org/a.git'", 'abc12345'],
  ['sshpass -pabc12345 ssh', 'abc12345'], ['mysql -pabc12345 shop', 'abc12345'], ['mysql -h db -u root -pabc12345 shop', 'abc12345'],
  ['QyNTUxOQAAACDx\n-----END OPENSSH PRIVATE KEY-----', 'QyNTUxOQAAACDx'], [String.raw`AbC=\n-----END RSA PRIVATE KEY-----\n`, 'AbC='],
]

const ordinaryCases = ['mkdir -p dir', 'ssh -p 22', 'mysql -P 3306', 'psql -p 5432', 'notmysql -p x',
  'mysql --verbose -p x', 'mysql -h db --print-defaults', 'pass: 12', '# pass 12', '{"pass": true}', 'tests_pass: 12', 'compass: 北', 'bypass=1', 'sessionId=abc', 'session: 甲', 'cookie: string', 'cookies: 3',
  'docker run -u 1000:1000 -p 8080:80 img', 'docker compose -p shop up', 'docker login registry.example.org', 'redis-cli -a', 'cp -a x y', 'rsync -a a b', 'unzip -p a.zip b.txt', '7z a out.7z x', 'openssl rand -hex 8', 'lftp -u me host', 'curl -u 名字', 'curl https://example.org/user:abc', 'curl -o a:b', '普通一行\n-----END-----', '选项 --token', 'token 用量 300', 'keyboard', 'monkey patch', 'author 是谁', '关键 key 在于测试',
  'keyboard=x', 'monkey: x', 'author=x', 'authority: x', '--keyboard x', '--monkey x', '--author x', '--authority x',
  'DB_PASSWORD=', 'DB_PASSWORD=\nMODE=dev', 'Authorization:\nContent-Type: text/plain', '--password= --verbose', '--password=""', "--password ''", 'client_credentials: ""', String.raw`{\"auth\":\"\"}`]

it.each(credentialCases)('凭据键守卫同时拦截并遮挡非空值 %s', (sample, value) => {
  expect.soft(isExplainSensitive(sample, [])).toBe(true)
  const masked = redactExplainText(sample)
  expect.soft(masked).toContain('[已隐藏]')
  for (const part of value.split('\n')) expect.soft(masked).not.toContain(part)
})

it.each(ordinaryCases)('凭据键守卫保留普通文本与空值 %s', sample => {
  expect(isExplainSensitive(sample, [])).toBe(false)
  expect(redactExplainText(sample)).toBe(sample)
})

it('很长的怪内容也很快看完', () => {
  // 每一种都是某条规则会从很多个位置重新开始找的样子。
  for (const part of ['a', 'a ', 'abc\\n', String.raw`\n`, ' ', '=', '-', 'curl x ', 'mysql x ', 'docker login x ', 'zip x ', 'cookie: x ', '-----BEGIN KEY ']) {
    const text = part.repeat(100_000 / part.length), from = performance.now()
    redactExplainText(text)
    isExplainSensitive(text, [])
    expect(performance.now() - from, part).toBeLessThan(3000)
  }
})

it('凭据键守卫命中后模拟 fetch 零调用，普通端口参数仍能发送', async () => {
  const { enable, explain, explainFetch } = await fixture()
  await enable()
  for (const [sample] of credentialCases) {
    expect.soft(await explain({...request, parts: cardParts(sample)}), sample).toEqual(fail('sensitive'))
  }
  expect(explainFetch).not.toHaveBeenCalled()
  explainFetch.mockResolvedValueOnce(reply())
  expect(await explain({...request, parts: cardParts('psql -p 5432')})).toMatchObject({ok: true})
  expect(explainFetch).toHaveBeenCalledOnce()
})

it.each([
  new Error('net::ERR_INTERNET_DISCONNECTED'),
  Object.assign(new Error('无法解析域名'), {code: 'ERR_NAME_NOT_RESOLVED'}),
  new TypeError('fetch failed', {cause: new Error('net::ERR_PROXY_CONNECTION_FAILED')}),
])('连接前失败按零用量结算，两次失败后 3000 预算仍可发送第三次（%s）', async error => {
  const { settings, explain, explainFetch, file } = await fixture({explain: {
    enabled: true, projects: [project], month: '2026-01', monthTokens: 0, monthLimit: 3000,
  }})
  explainFetch.mockRejectedValueOnce(error).mockRejectedValueOnce(error).mockResolvedValueOnce(reply(17))
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await explain(request)).toEqual(fail('network'))
    expect.soft((await settings.get()).explain.monthTokens).toBe(0)
    expect.soft(JSON.parse(await readFile(file, 'utf8')).pending ?? []).toEqual([])
  }
  expect(await explain(request)).toMatchObject({ok: true, cached: false})
  expect((await settings.get()).explain.monthTokens).toBe(17)
  expect(explainFetch).toHaveBeenCalledTimes(3)
})

it('已收到响应后断网或发送结果未知时保留各自的预留', async () => {
  const { enable, explain, explainFetch, file } = await fixture()
  await enable()
  const interrupted = new ReadableStream({start(controller) { controller.error(new Error('net::ERR_INTERNET_DISCONNECTED')) }})
  explainFetch.mockResolvedValueOnce(new Response(interrupted))
    .mockRejectedValueOnce(new Error('net::ERR_CONNECTION_RESET'))
    .mockRejectedValueOnce(new Error('net::ERR_TIMED_OUT'))
  for (let count = 1; count <= 3; count++) {
    expect(await explain(request)).toEqual(fail('network'))
    expect(JSON.parse(await readFile(file, 'utf8')).pending).toHaveLength(count)
  }
})
