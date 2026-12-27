import childProcess, { type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { inspect } from 'node:util'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { draftId, DraftStore } from '../../src/main/draft-store.ts'
import { GroupSpeech } from '../../src/main/group-speech.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import { TroubleLog, type Trouble } from '../../src/main/trouble.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

let dir: string, file: string, at: number
const opened: TroubleLog[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), '报错-'))
  file = join(dir, 'trouble.json')
  at = 1_000_000
})

afterEach(() => {
  while (opened.length) opened.pop()!.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
  try { chmodSync(join(dir, 'drafts'), 0o700) } catch { /* 忽略不存在的目录。 */ }
  rmSync(dir, { recursive: true, force: true })
})

const read = (target = file): Trouble[] => JSON.parse(readFileSync(target, 'utf8'))
const log = (target = file) => {
  const one = new TroubleLog(target, '7.2.0', () => at)
  opened.push(one)
  return one
}

it('同一处反复出错只记一条，写明几次和最近一次，重开以后接着数', () => {
  const one = log()
  const fail = (n: number) => one.add('后台', `保存第 ${n} 条失败`, new Error('磁盘满'))
  fail(12)
  at += 5000
  fail(13)
  one.save()
  at++
  expect(read()).toMatchObject([{ where: '后台', count: 2, first: 1_000_000, last: 1_005_000, version: '7.2.0' }])
  log().add('界面', '打不开')
  expect(read().map(row => row.count)).toEqual([1, 2])
})

it('不把密钥和家目录写进文件，只有本人能读', () => {
  log().add('后台', '登录失败 api_key: sk-abcdefghijklmnop1234', homedir() + '/项目/a.ts')
  expect(readFileSync(file, 'utf8')).not.toMatch(/abcdefghijklmnop/u)
  expect(readFileSync(file, 'utf8')).not.toContain(homedir())
  expect(statSync(file).mode & 0o777).toBe(0o600)
})

it('重复的错一分钟最多写一次盘，种类只留最近 100 种，文件坏了也照样能记', () => {
  writeFileSync(file, '坏的')
  const one = log()
  one.add('后台', '甲')
  one.add('后台', '甲')
  expect(read()[0]!.count).toBe(1)
  at += 60_000
  one.add('后台', '甲')
  expect(read()[0]!.count).toBe(3)
  for (let i = 0; i < 120; i++) { at++; one.add('后台', '错' + String.fromCodePoint(0x4e00 + i)) }
  expect(read()).toHaveLength(100)
})

it('写盘前遮掉多行私钥整块、各种写法的 Authorization 令牌和格式化参数里的密钥', () => {
  const one = log()
  const pem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    'MIIEowIBAAKCAQEAnotARealKeyLineOne1234567890',
    'MIIEowIBAAKCAQEAnotARealKeyLineTwoABCDEFGHIJ',
    '-----END RSA PRIVATE KEY-----',
  ].join('\n')
  const truncatedPem = '-----BEGIN OPENSSH PRIVATE KEY-----\\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmU=\\nSecondSecretLineXYZ'
  one.add('后台', '读取证书失败', pem)
  one.add('后台', '截断证书', truncatedPem)
  one.add('后台', '请求失败 Authorization: Token demoValue123456 (status 401)')
  one.add('后台', '代理失败 Proxy-Authorization: Basic dXNlcjpwYXNzMTIz')
  one.add('后台', '签名失败 Authorization: AWS4-HMAC-SHA256 Credential=AKIA12345/2026, SignedHeaders=host, Signature=deadbeef998877')
  one.add('后台', '摘要失败 Authorization: Digest username="alice", realm="app", response="digestSecret789"')
  one.add('后台', '头对象', { Authorization: 'Api-Key headerSecret456' })
  one.add('后台', 'api_key=%s', 'formatSecretValue999')
  one.add('后台', 'Authorization: Token %s (status %d)', 'formattedAuthToken888', 403)
  one.save()

  const raw = readFileSync(file, 'utf8')
  for (const leaked of [
    'notARealKeyLineOne',
    'notARealKeyLineTwo',
    'b3BlbnNzaC1rZXktdjE',
    'SecondSecretLineXYZ',
    'demoValue123456',
    'dXNlcjpwYXNzMTIz',
    'deadbeef998877',
    'digestSecret789',
    'headerSecret456',
    'formatSecretValue999',
    'formattedAuthToken888',
  ]) {
    expect(raw, `不应泄露 ${leaked}`).not.toContain(leaked)
  }
  const rows = read()
  expect(rows.some(row => row.text.includes('(status 401)'))).toBe(true)
  expect(rows.some(row => row.text.includes('(status 403)'))).toBe(true)
})

it('遮住带引号的授权参数、签名、数组头和截断私钥', () => {
  const one = log()
  one.add('后台', 'Authorization: Basic %o (status 401)', '模拟凭据A123')
  one.add('后台', 'Authorization: Token %j (status 402)', '模拟凭据B123')
  one.add('后台', 'Authorization: Bearer %O (status 403)', '模拟凭据C123')
  one.add('后台', '签名 Authorization: AWS4-HMAC-SHA256 Credential=test/2026, SignedHeaders=host;x-test, Signature=sampleSecret123')
  one.add('后台', '数组头', { Authorization: ['Basic sampleSecret234', 'sampleSecret345'], statusCode: 407 })
  one.add('后台', '头列表', [['Proxy-Authorization', 'Token sampleSecret456']])
  one.add('后台', '字符串头', '["Authorization", "Basic sampleSecret567"]')
  one.add('后台', '证书', { pem: '-----BEGIN PRIVATE KEY-----\\nsampleSecret567\\nsampleSecret678' })
  one.add('后台', '读取失败', Object.assign(new Error('-----BEGIN PRIVATE KEY-----\nsampleSecret789'), { code: 'EIO' }))
  one.close()
  const raw = readFileSync(file, 'utf8')
  expect(raw).not.toMatch(/模拟凭据|sampleSecret/u)
  for (const status of [401, 402, 403]) expect(raw).toContain('(status ' + status + ')')
  expect(raw).toContain('statusCode: 407')
  expect(raw).toContain('code=EIO')
})

it('一兆字节报错在 20 毫秒内处理完，截断处不留半截密钥', () => {
  const one = log()
  // 保留审查时的 2.2 万字符连续编码段，让旧实现也能在测试超时前给出耗时。
  const data = 'QWE1'.repeat(5500).padEnd(1024 * 1024, 'x ')
  for (const [label, value] of [
    ['编码失败 %o', { data }],
    ['消息失败 %s', new Error('QWE1'.repeat(256 * 1024))],
    ['证书失败', '-----BEGIN PRIVATE KEY-----\nsampleSecret123' + data],
  ] as const) {
    const start = performance.now()
    one.add('后台', label, value)
    expect(performance.now() - start, label).toBeLessThan(20)
  }
  one.add('后台', '请求失败 ' + ' '.repeat(1970) + 'api_key=sk-sampleSecret' + data)
  one.add('后台', '密钥 ' + ' '.repeat(1980) + 'sampleSecret123 是密码 ' + data)
  one.close()
  const rows = read()
  expect(rows).toHaveLength(5)
  for (const { text } of rows) {
    expect(text.length).toBeLessThanOrEqual(2000)
    expect(text).not.toMatch(/sk-sa|sample|QWE1/u)
  }
})

it('长退出码、错误对象的退出码和正文数字中的错误码各自计数', () => {
  const one = log()
  for (const code of [-1073741819, -1073740791]) one.add('界面', '窗口停了', 'crashed', code)
  for (const code of [1, 2]) {
    one.add('后台', '退出失败', Object.assign(new Error('任务 12'), { exitCode: code }))
    one.add('后台', '写入失败', Object.assign(new Error('任务 12'), { code }))
    one.add('后台', '超长码', Object.assign(new Error('失败'), { code: 1234567890 + code }))
    one.add('后台', '十六进制码', 'code=0x8000000' + code)
  }
  one.close()
  const rows = read()
  for (const prefix of ['窗口停了', '退出失败', '写入失败', '超长码', '十六进制码']) {
    expect(rows.filter(row => row.text.startsWith(prefix)), prefix).toHaveLength(2)
  }
})

it('应用退出时不记随之停止的窗口和辅助进程，平时单独被杀仍记', async () => {
  const host = await standaloneFixture(dir)
  try {
    host.app.emit('web-contents-created', {}, host.window.webContents)
    const killed = { reason: 'killed', exitCode: 15 }
    const stop = () => {
      host.window.webContents.emit('render-process-gone', {}, killed)
      for (const type of ['Utility', 'GPU']) host.app.emit('child-process-gone', {}, { ...killed, type })
    }
    stop()
    const failures = () => read().filter(row => row.text.includes('killed 15'))
    expect(failures()).toHaveLength(3)
    host.app.emit('before-quit', { preventDefault() {} })
    stop()
    expect(failures().map(row => row.count)).toEqual([1, 1, 1])
  } finally { host.dispose() }
})

it('同一处编号或时间变化仍合成一条，退出码、错误码、状态码和调用位置不同时分开记', () => {
  const one = log()
  one.add('界面', '窗口停了', 'crashed', 4)
  at += 100
  one.add('界面', '窗口停了', 'crashed', 11)
  at += 100
  one.add('后台', '请求失败 statusCode=401')
  at += 100
  one.add('后台', '请求失败 statusCode=500')
  at += 100
  one.add('后台', '写盘失败', Object.assign(new Error('失败'), { code: 'ENOENT', stack: 'Error: 失败\n    at write (a.ts:12:4)' }))
  at += 100
  one.add('后台', '写盘失败', Object.assign(new Error('失败'), { code: 'EACCES', stack: 'Error: 失败\n    at write (a.ts:12:4)' }))
  at += 100
  one.add('后台', '写盘失败', Object.assign(new Error('失败'), { code: 'ENOENT', stack: 'Error: 失败\n    at write (a.ts:98:2)' }))
  at += 100
  one.add('后台', '2026-12-25T23:59:59.001Z 任务 550e8400-e29b-41d4-a716-446655440000 pid=1001 失败')
  at += 100
  one.add('后台', '2026-12-26T00:00:01.200Z 任务 123e4567-e89b-12d3-a456-426614174000 pid=2002 失败')
  one.save()

  const rows = read()
  expect(rows.filter(row => row.text.startsWith('窗口停了 crashed'))).toHaveLength(2)
  expect(rows.filter(row => row.text.startsWith('请求失败 statusCode='))).toHaveLength(2)
  expect(rows.filter(row => row.text.startsWith('写盘失败'))).toHaveLength(3)
  const merged = rows.filter(row => row.text.includes('pid='))
  expect(merged).toHaveLength(1)
  expect(merged[0]!.count).toBe(2)
})

it('重复报错有未写盘变化时到一分钟补写一次，退出时立即写完并清掉计时器', () => {
  vi.useFakeTimers()
  const one = log()
  one.add('后台', '跨天重复错')
  expect(read()[0]!.count).toBe(1)

  // 2 秒后再次报错：先不立刻写盘，但在距上次写盘满一分钟时补写。
  at += 2_000
  one.add('后台', '跨天重复错')
  expect(read()[0]!.count).toBe(1)
  expect(vi.getTimerCount()).toBe(1)

  vi.advanceTimersByTime(57_999)
  expect(read()[0]!.count).toBe(1)
  at += 58_000
  vi.advanceTimersByTime(1)
  expect(read()[0]!.count).toBe(2)
  expect(vi.getTimerCount()).toBe(0)

  // 再次重复报错后直接退出：立刻补写并清掉计时器。
  at += 3_000
  one.add('后台', '跨天重复错')
  expect(read()[0]!.count).toBe(2)
  expect(vi.getTimerCount()).toBe(1)

  one.close()
  expect(vi.getTimerCount()).toBe(0)
  expect(read()[0]!.count).toBe(3)

  // 退出后再记一次：直接写盘，不新建计时器。
  at += 1_000
  one.add('后台', '跨天重复错')
  expect(vi.getTimerCount()).toBe(0)
  expect(read()[0]!.count).toBe(4)
})

it('记录时不触发对象的自定义格式化函数和取值函数，记录失败也不影响应用', () => {
  let calls = 0
  const tricky: Record<PropertyKey, unknown> = {
    normal: 'ok',
    get secret() { calls++; return 'leaked-getter' },
    [inspect.custom]() { calls++; return 'custom-format' },
    toString() { calls++; return 'to-string' },
    toJSON() { calls++; return { bad: true } },
    [Symbol.toPrimitive]() { calls++; return 'primitive' },
  }
  Object.defineProperty(tricky, Symbol.toStringTag, { get() { calls++; return 'Tag' } })

  const trickyError = new Error('orig')
  Object.defineProperty(trickyError, 'message', { get() { calls++; return 'bad-msg' } })
  Object.defineProperty(trickyError, 'name', { get() { calls++; return 'BadErr' } })
  Object.defineProperty(trickyError, 'stack', { get() { calls++; return 'BadStack' } })
  Object.defineProperty(trickyError, 'extra', { enumerable: true, get() { calls++; return 'x' } })

  const proxied = new Proxy({ a: 1 }, {
    get(target, key) { calls++; return target[key as keyof typeof target] },
  })

  const one = log()
  one.add('后台', '对象 %s %o %d', tricky, tricky, tricky, trickyError, proxied)
  one.save()
  expect(calls).toBe(0)
  expect(read()[0]!.text).not.toContain('leaked-getter')

  // 把目标路径占成目录，模拟写盘失败：绝不抛错。
  const brokenPath = join(dir, 'as-dir')
  mkdirSync(brokenPath)
  const broken = log(brokenPath)
  expect(() => broken.add('后台', '写不进去')).not.toThrow()
  expect(() => broken.save()).not.toThrow()
  expect(() => broken.close()).not.toThrow()
})

it('沙箱加载主进程正常，反复加载不叠加监听也不重复改写 console.error，且原错误处理不变', async () => {
  const hostConsoleError = console.error
  let inspectCalls = 0
  const rawConsoleError = vi.fn((...args: unknown[]) => {
    for (const arg of args) {
      if (arg && typeof arg === 'object' && inspect.custom in arg) {
        (arg as { [inspect.custom]: () => string })[inspect.custom]()
      }
    }
  })
  const home = mkdtempSync(join(tmpdir(), 'trouble-host-'))
  try {
    const host = await standaloneFixture(home, undefined, undefined, { consoleError: rawConsoleError })
    try {
      expect(console.error).toBe(hostConsoleError)
      expect(host.sandboxProcess.listenerCount('uncaughtExceptionMonitor')).toBe(1)

      // 同一沙箱重复加载主进程：不叠加监听，也不把 console.error 包成两层。
      host.reloadMain(true)
      expect(host.sandboxProcess.listenerCount('uncaughtExceptionMonitor')).toBe(1)
      expect(console.error).toBe(hostConsoleError)

      const obj = { [inspect.custom]() { inspectCalls++; return 'once' }, api_key: 'sk-1234567890abcdef' }
      host.sandboxConsole.error('失败 %o', obj)
      expect(rawConsoleError).toHaveBeenCalledTimes(1)
      expect(inspectCalls).toBe(1)

      // uncaughtExceptionMonitor 只旁听并记盘，不影响已有其他监听。
      const otherListener = vi.fn()
      host.sandboxProcess.on('uncaughtExceptionMonitor', otherListener)
      const boom = new Error('未捕获异常')
      host.sandboxProcess.emit('uncaughtExceptionMonitor', boom)
      expect(otherListener).toHaveBeenCalledExactlyOnceWith(boom)

      const rows = read(join(home, 'trouble.json'))
      expect(rows.some(row => row.text.includes('没接住的错误') && row.text.includes('未捕获异常'))).toBe(true)
      expect(readFileSync(join(home, 'trouble.json'), 'utf8')).not.toContain('1234567890abcdef')
    } finally { host.dispose() }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

it('窗口加载失败、托盘创建失败与备份恢复失败都在原失败分支旁记一次，原行为不变', async () => {
  const home = mkdtempSync(join(tmpdir(), 'trouble-main-branches-'))
  try {
    // 放一个损坏的恢复请求，触发启动恢复备份失败（仍会弹通知且不阻断启动）。
    writeFileSync(join(home, 'restore-request.json'), '{"version":1,"name":"bad-id"}')
    const host = await standaloneFixture(home, undefined, undefined, { trayError: true })
    try {
      await vi.waitFor(() => {
        expect(existsSync(join(home, 'trouble.json'))).toBe(true)
        const rows = read(join(home, 'trouble.json'))
        expect(rows.some(row => row.where === '后台' && row.text.includes('托盘创建失败'))).toBe(true)
        expect(rows.some(row => row.where === '后台' && row.text.includes('恢复备份失败'))).toBe(true)
      })
      expect(host.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Agent 监控台' }))

      // 手动触发不存在的备份恢复：照常返回 failed，同时记一次。
      const restored = await host.handlers.get('monitor:dispatch')!(host.event, 'project-restore', 'nonexistent-backup')
      expect(restored).toMatchObject({ state: 'failed' })
      expect(read(join(home, 'trouble.json')).some(row => row.text.includes('恢复备份失败') && row.text.includes('找不到了'))).toBe(true)

      // 模拟窗口加载失败：记一次且仍触发退避重试。
      const loadSpy = vi.spyOn(host.window, 'loadFile').mockRejectedValueOnce(new Error('加载失败 EIO'))
      host.window.webContents.emit('render-process-gone', {}, { reason: 'crashed', exitCode: 11 })
      await vi.waitFor(() => {
        expect(loadSpy).toHaveBeenCalledTimes(1)
        const rows = read(join(home, 'trouble.json'))
        expect(rows.some(row => row.where === '界面' && row.text.includes('窗口加载失败') && row.text.includes('加载失败 EIO'))).toBe(true)
      }, { timeout: 5000 })
    } finally { host.dispose() }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

it('用量工作线程异常时记一次且返回不变，正常关闭不误记', async () => {
  const reports: unknown[][] = []
  // 1. 启动失败（指向不存在的脚本）
  const badPath = new MonitorUsageReader(join(dir, 'absent-worker.cjs'), dir, undefined, undefined, undefined, (...parts) => {
    reports.push(parts)
  })
  try {
    expect((await badPath.read()).antigravity?.state).toBe('error')
    expect(reports).toHaveLength(1)
    expect(String(reports[0]![0])).toContain('用量工作线程')
  } finally { await badPath.close() }

  // 2. 工作线程异常退出（退出码 7）且记录器抛错也不影响原返回
  const crashReports: unknown[][] = []
  const crashWorker = join(dir, 'crash-worker.cjs')
  writeFileSync(crashWorker, 'process.exit(7)\n')
  const crashing = new MonitorUsageReader(crashWorker, dir, undefined, undefined, undefined, (...parts) => {
    crashReports.push(parts)
    throw new Error('记录器失败')
  })
  try {
    expect((await crashing.read()).antigravity?.state).toBe('error')
    expect(crashReports).toHaveLength(1)
    expect(crashReports[0]).toEqual(['用量工作线程退出', 'local', 7])
  } finally { await crashing.close() }

  // 3. 工作线程顶层异常回传裸 { state: 'error' }：记一次且返回 error
  const innerReports: unknown[][] = []
  const innerWorker = join(dir, 'inner-error-worker.cjs')
  writeFileSync(innerWorker, `const { parentPort } = require('node:worker_threads')
parentPort.on('message', () => parentPort.postMessage({ state: 'error' }))
`)
  const innerError = new MonitorUsageReader(innerWorker, dir, undefined, undefined, undefined, (...parts) => { innerReports.push(parts) })
  try {
    expect((await innerError.read()).antigravity?.state).toBe('error')
    expect(innerReports).toEqual([['用量工作线程内部出错', 'local']])
  } finally { await innerError.close() }

  // 4. 正常退出的工作线程：主动 close 不误记
  const okReports: unknown[][] = []
  const okWorker = join(dir, 'ok-worker.cjs')
  writeFileSync(okWorker, `const { parentPort } = require('node:worker_threads')
parentPort.on('message', () => parentPort.postMessage({ state: 'missing', observedAt: Date.now() }))
`)
  const healthy = new MonitorUsageReader(okWorker, dir, undefined, undefined, undefined, (...parts) => { okReports.push(parts) })
  try {
    expect((await healthy.read()).antigravity?.state).toBe('missing')
  } finally { await healthy.close() }
  expect(okReports).toEqual([])
})

it('语音助手启动失败和异常退出记一次且返回 failed，正常拒权或主动关闭不误记', async () => {
  const home = mkdtempSync(join(tmpdir(), 'trouble-speech-'))
  try {
    const host = await standaloneFixture(home)
    try {
      const voice = host.bridge.dispatch!
      const spawn = vi.spyOn(childProcess, 'spawn')
      const makeChild = () => {
        const child = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(),
          send(type: string, text?: string) { this.stdout.write(JSON.stringify({ type, text }) + '\n') },
          close(code = 0) { this.stdout.end(); this.emit('close', code) },
        })
        spawn.mockReturnValueOnce(child as unknown as ChildProcess)
        return child
      }

      // 启动失败
      spawn.mockImplementationOnce(() => { throw new Error('spawn EPERM') })
      expect(await voice.listen()).toBe('failed')

      // 异常退出码 2
      const crashed = makeChild()
      const started = voice.listen()
      crashed.send('ready')
      expect(await started).toBe('ok')
      const heard = voice.stopListening()
      crashed.close(2)
      expect(await heard).toBe('failed')

      // 权限被拒（正常退出码 0）：不误记
      const denied = makeChild()
      const askDenied = voice.listen()
      denied.send('denied')
      denied.close(0)
      expect(await askDenied).toBe('denied')

      // 主动关闭（dispose）：不误记
      const active = makeChild()
      const askActive = voice.listen()
      active.send('ready')
      expect(await askActive).toBe('ok')
      host.window.emit('closed')
      active.close(1)

      const rows = read(join(home, 'trouble.json'))
      expect(rows.filter(row => row.text.includes('语音助手'))).toHaveLength(2)
      expect(rows.some(row => row.text.includes('语音助手启动失败'))).toBe(true)
      expect(rows.some(row => row.text.includes('语音助手异常退出 2'))).toBe(true)
    } finally { host.dispose() }
  } finally { rmSync(home, { recursive: true, force: true }) }

  // 记录器自身抛错时，GroupSpeech 仍照常返回 failed，不抛出异常。
  const brokenReports: unknown[][] = []
  const brokenSpeech = new GroupSpeech((...parts) => {
    brokenReports.push(parts)
    throw new Error('记录器自身失败')
  })
  expect(await brokenSpeech.listen(() => {})).toBe('failed')
  expect(brokenReports).toHaveLength(1)
})

it('草稿保存失败时在失败分支旁记一次，不泄露正文且返回值不变', async () => {
  const reports: unknown[][] = []
  const store = new DraftStore(dir, (...parts) => {
    reports.push(parts)
    throw new Error('记录器自身失败')
  })
  const place = 'idea' as const

  // 1. 磁盘权限拒绝写盘
  expect(await store.save(place, { text: '初始内容' })).toBe(true)
  chmodSync(join(dir, 'drafts'), 0o500)
  expect(await store.save(place, { text: '私密草稿正文_SECRET_123' })).toBe(false)
  chmodSync(join(dir, 'drafts'), 0o700)
  expect(reports).toHaveLength(1)
  expect(reports[0]![0]).toBe('草稿保存失败')
  expect(JSON.stringify(reports)).not.toContain('私密草稿正文_SECRET_123')

  // 2. 原草稿文件损坏
  writeFileSync(join(dir, draftId(place)), '{坏掉的json')
  expect(await store.save(place, { text: '新的草稿' })).toBe(false)
  expect(reports).toHaveLength(2)
  expect(reports[1]).toEqual(['草稿保存失败', place, '原文件损坏'])
})
