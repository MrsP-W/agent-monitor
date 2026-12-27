import { spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { AgyUsageReader } from '../../src/main/agy-usage.ts'
import { ChatCli } from '../../src/main/chat-cli.ts'
import * as loginShell from '../../src/main/login-shell-environment.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'
import { quotaSlots, usageAlertReport, usageStatus } from '../../src/renderer/workbench/monitor/usage-alerts.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

vi.mock('node:child_process', async importOriginal => {
  const childProcess = await importOriginal<typeof import('node:child_process')>()
  return { ...childProcess, spawn: vi.fn(childProcess.spawn) }
})

const now = Date.parse('2020-01-01T12:00:00Z')
const updatedAt = new Date(now - 30_000).toISOString()
const snapshot = JSON.stringify({ generatedAt: updatedAt, entries: [
  { provider: 'antigravity', usageRows: [{ title: 'Gemini', window: { windowMinutes: 10080, usedPercent: 100 } }],
    tokenUsage: { updatedAt, last30DaysTokens: 73, last30DaysCostUSD: 2 } },
  { provider: 'codex', primary: { usedPercent: 20 }, creditsRemaining: 18 },
  { provider: 'claude', primary: { usedPercent: 30 } },
] })
const fixture = new URL('../fixtures/agy-usage.json', import.meta.url)

async function setup() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-agy-')))
  const system = join(home, '系统')
  const binary = join(home, '.local/bin/agy')
  const env: NodeJS.ProcessEnv = {}
  const probe = vi.spyOn(loginShell, 'probeLoginShell').mockResolvedValue({ inspected: true, values: { PATH: '' } })
  onTestFinished(() => probe.mockRestore())
  const cli = new ChatCli(home, env, system)
  const agy = new AgyUsageReader(cli, () => true)
  const observe = vi.fn()
  const reader = new MonitorUsageReader('', home, () => ({ text: Promise.resolve(snapshot), kill() {} }), observe, agy)
  onTestFinished(async () => {
    await reader.close()
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  await copyFile(fixture, join(home, 'usage.json'))
  const install = async (body = 'cat "$HOME/usage.json"', path = binary) => {
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '#!/bin/sh\necho "$0" >> "$HOME/calls"\n' + body + '\n', { mode: 0o700 })
  }
  const calls = async () => (await readFile(join(home, 'calls'), 'utf8')).trim().split('\n')
  return { home, system, env, binary, cli, agy, reader, observe, probe, install, calls, sample: (at = now) => reader.read(at, false) }
}

it('用 agy 的分组额度替换旧账号额度，保留用量、其他助手和断更检查的原始快照', async () => {
  const { home, sample, install, observe } = await setup()
  await install(`test "$#" = 2 && test "$1" = usage && test "$2" = --json || exit 1
test "$AGY_CLI_DISABLE_AUTO_UPDATE" = true && test "$BROWSER" = /usr/bin/false || exit 2
test "$(command -v open)" -ef /usr/bin/false || exit 3
if read -r input; then exit 4; fi
pwd > "$HOME/workdir"
cat "$HOME/usage.json"`)
  const value = await sample()
  expect(value.antigravity).toMatchObject({ groupedQuotas: true, state: 'ok', observedAt: now, tokens: 73, cost: { amount: 2 } })
  expect(value.antigravity?.quotas).toEqual([
    { group: 'Gemini', windowMinutes: 10080, usedPercent: expect.closeTo(37.5, 9), resetsAt: Date.parse('2020-01-07T12:00:00Z'), observedAt: now, source: 'codexbar' },
    { group: 'Gemini', windowMinutes: 300, usedPercent: 100, resetsAt: Date.parse('2020-01-01T14:00:00Z'), observedAt: now, source: 'codexbar' },
    { group: 'Claude/GPT', windowMinutes: 10080, usedPercent: 0, observedAt: now, source: 'codexbar' },
    { group: 'Claude/GPT', windowMinutes: 300, usedPercent: 0, observedAt: now, source: 'codexbar' },
  ])
  expect(value.codex).toMatchObject({ quotas: [{ usedPercent: 20 }], creditsRemaining: 18 })
  expect(value.claude?.quotas).toMatchObject([{ usedPercent: 30 }])
  expect(value.widgetUpdatedAt).toBe(now - 30_000)
  expect(observe.mock.calls[0]![0].antigravity.quotas).toMatchObject([{ usedPercent: 100, windowMinutes: 10080 }])
  const slots = quotaSlots(value.antigravity, now)
  const report = usageAlertReport(usageStatus(value, now), [{ agent: 'antigravity', slots }])
  expect(Array.isArray(report) && report.filter(alert => alert.kind === 'low')).toMatchObject([
    { group: 'Gemini', window: '5h', kind: 'low', exhausted: true },
  ])
  const cwd = (await readFile(join(home, 'workdir'), 'utf8')).trim()
  expect(cwd).not.toBe(home)
  await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('跳过未知组和无效桶，缺失窗口既不算零也不从旧账号补齐', async () => {
  const { home, sample, install } = await setup()
  const groups = [
    { name: '其他', buckets: [{ window: 'weekly', remaining_fraction: 0 }] },
    { name: 'Gemini Models', buckets: [null, {}, { remaining_fraction: 0 }, { window: '5h' },
      ...[null, '0', -1, 1.01].map(remaining_fraction => ({ window: 'weekly', remaining_fraction })),
      { window: 'daily', remaining_fraction: 0 }, { window: '5h', remaining_fraction: 0.75 }] },
    { name: 'Claude and GPT models' },
  ]
  await writeFile(join(home, 'usage.json'), JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } }))
  await install()
  const value = (await sample()).antigravity
  expect(value?.quotas).toMatchObject([{ group: 'Gemini', windowMinutes: 300, usedPercent: 25 }])
  expect(quotaSlots(value, now).map(slot => slot.state)).toEqual(['live', 'missing', 'missing', 'missing'])
})

it.each([
  ['非零退出', 'cat "$HOME/usage.json"; exit 1'],
  ['未登录', `sed 's/"SUCCESS"/"ERROR"/' "$HOME/usage.json"`],
  ['旧版本', 'echo "unknown flag: --json"'],
  ['结构不符', 'echo "{}"'],
  ['无有效窗口', `echo '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{}]}]}}}'`],
  ['输出超限', 'cat "$HOME/usage.json"; /usr/bin/head -c 1048576 /dev/zero >&2'],
])('%s时丢弃上次成功结果，回到 CodexBar，失败也节流', async (_, body) => {
  const { sample, install, calls } = await setup()
  await install()
  expect((await sample()).antigravity?.quotas).toHaveLength(4)
  await install(body)
  for (const elapsed of [300_000, 330_000]) {
    expect((await sample(now + elapsed)).antigravity?.quotas).toMatchObject([{ usedPercent: 100, observedAt: now - 30_000 }])
  }
  expect(await calls()).toHaveLength(2)
})

it('找不到 agy 或指定路径不可用时不启动进程，即使默认位置有可执行文件', async () => {
  const { home, env, install, sample } = await setup()
  vi.mocked(spawn).mockClear()
  expect((await sample()).antigravity?.quotas).toHaveLength(1)
  await install()
  env.ANTIGRAVITY_CLI_PATH = join(home, '不存在')
  expect((await sample(now + 300_000)).antigravity?.quotas).toHaveLength(1)
  expect(spawn).not.toHaveBeenCalled()
  delete env.ANTIGRAVITY_CLI_PATH
  await sample(now + 600_000)
  expect(spawn).toHaveBeenCalledOnce()
})

it('只按指定路径、用户目录、两个 Homebrew 目录的优先级发现命令', async () => {
  const { home, system, binary, env, install, cli, probe } = await setup()
  const paths = [join(home, '手动指定'), binary, join(system, 'opt/homebrew/bin/agy'), join(system, 'usr/local/bin/agy')]
  for (const path of paths) await install(undefined, path)
  env.ANTIGRAVITY_CLI_PATH = paths[0]
  for (const path of paths) {
    expect((await cli.discover('agy'))?.path).toBe(path)
    delete env.ANTIGRAVITY_CLI_PATH
    await rm(path)
  }
  expect(probe).not.toHaveBeenCalled()
})

it('从登录 Shell PATH 发现 env node 形式的 agy 并运行，固定目录命中不探测 Shell 但运行时补齐 node 路径', async () => {
  const { home, env, binary, cli, probe, sample } = await setup()
  const nodeDir = join(home, '.nvm/versions/node/v22/bin')
  const pnpmDir = join(home, 'pnpm/bin')
  await mkdir(nodeDir, { recursive: true })
  await mkdir(pnpmDir, { recursive: true })
  await symlink(process.execPath, join(nodeDir, 'node'))
  const nodeScript = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path')
if (process.env.OTHER_SECRET !== undefined) process.exit(2)
process.stdout.write(fs.readFileSync(path.join(process.env.HOME, 'usage.json'), 'utf8'))
`
  const pathBinary = join(pnpmDir, 'agy')
  await writeFile(pathBinary, nodeScript, { mode: 0o700 })
  probe.mockResolvedValue({ inspected: true, values: { PATH: `:${nodeDir}:.:${pnpmDir}`, OTHER_SECRET: '不应透传' } })

  expect((await cli.discover('agy'))?.path).toBe(pathBinary)
  expect(await cli.hasAssistantExecutable()).toBe(true)
  expect((await sample()).antigravity?.quotas).toHaveLength(4)

  // 固定目录命中时 discover 不探测 Shell，但真正跑 agy usage 时仍补齐登录 Shell 的 PATH 以找到 node。
  await mkdir(dirname(binary), { recursive: true })
  await writeFile(binary, nodeScript, { mode: 0o700 })
  probe.mockClear()
  expect((await cli.discover('agy'))?.path).toBe(binary)
  expect(probe).not.toHaveBeenCalled()
  expect((await sample(now + 300_000)).antigravity?.quotas).toHaveLength(4)
  expect(probe).toHaveBeenCalled()

  // ANTIGRAVITY_CLI_PATH 覆盖优先级不变，指向不存在路径时不回退到登录 Shell PATH。
  probe.mockClear()
  env.ANTIGRAVITY_CLI_PATH = join(home, '不存在')
  expect(await cli.discover('agy')).toBeUndefined()
  expect(probe).not.toHaveBeenCalled()
})

it('并发刷新共用一次查询，五分钟内沿用采集时间，重新可见超过一分钟才补查', async () => {
  const { sample, agy, install, calls } = await setup()
  await install()
  const first = await Promise.all([sample(), sample()])
  expect(first[0]?.antigravity).toEqual(first[1]?.antigravity)
  agy.setVisible(true)
  await sample(now + 60_000)
  agy.setVisible(true)
  expect((await sample(now + 299_999)).antigravity?.observedAt).toBe(now)
  expect(await calls()).toHaveLength(1)
  expect((await sample(now + 300_000)).antigravity?.observedAt).toBe(now + 300_000)
  agy.setVisible(false)
  agy.setVisible(true)
  expect((await sample(now + 360_001)).antigravity?.observedAt).toBe(now + 360_001)
  expect(await calls()).toHaveLength(3)
})

const hang = `sleep 120 &
echo "$$ $!" > "$HOME/pids"
pwd > "$HOME/workdir"
wait`

async function running(home: string) {
  // 并行跑整套测试时，新脚本首次启动可能超过一秒。等脚本写完标记再推进模拟时间。
  const cwd = await vi.waitFor(async () => {
    const path = (await readFile(join(home, 'workdir'), 'utf8')).trim()
    expect(path).toBeTruthy()
    return path
  }, { timeout: 5000 })
  const pids = (await readFile(join(home, 'pids'), 'utf8')).trim().split(' ').map(Number)
  expect((await stat(cwd)).mode & 0o777).toBe(0o700)
  for (const pid of pids) expect(process.kill(pid, 0)).toBe(true)
  return async () => {
    // 读数可能先按 5 秒上限交回，进程退出和目录清理随后才完成。
    await vi.waitFor(async () => {
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u)
      await expect(stat(cwd)).rejects.toMatchObject({ code: 'ENOENT' })
    }, { timeout: 5000 })
  }
}

it.each(['超时', '退出'])('%s时杀掉 agy 及其子进程并清理私有工作目录', async reason => {
  const { home, install, sample, reader } = await setup()
  await install(hang)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const value = sample()
    const stopped = await running(home)
    if (reason === '超时') await vi.advanceTimersByTimeAsync(60_000)
    else await reader.close()
    expect((await value).antigravity?.quotas).toMatchObject([{ usedPercent: 100, windowMinutes: 10080 }])
    await stopped()
  } finally { vi.useRealTimers() }
}, 10_000)

it('设置关闭时不运行，重新开启后能读取，查询期间关闭立即终止', async () => {
  const { home, install, calls } = await setup()
  await install()
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => vi.useRealTimers())
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  await host.bridge.settings!.set('antigravity', false)
  await host.bridge.usage()
  await expect(calls()).rejects.toMatchObject({ code: 'ENOENT' })
  await host.bridge.settings!.set('antigravity', true)
  expect((await host.bridge.usage())?.antigravity?.quotas).toHaveLength(4)
  await install(hang)
  vi.setSystemTime(Date.now() + 61_000)
  host.window.show()
  const value = host.bridge.usage()
  const stopped = await running(home)
  await host.bridge.settings!.set('antigravity', false)
  expect((await value)?.antigravity?.quotas).toBeUndefined()
  await stopped()
  expect(await calls()).toHaveLength(2)
}, 10_000)

it('agy 卡住时最多等 5 秒，先交回 CodexBar 的读数，不拖慢其他助手的额度', async () => {
  const { sample, install } = await setup()
  await install('sleep 30')
  const started = Date.now()
  const value = await sample()
  expect(Date.now() - started).toBeLessThan(8_000)
  expect(value.codex?.quotas?.length).toBeGreaterThan(0)
  expect(value.antigravity?.quotas).toEqual([expect.objectContaining({ group: 'Gemini', usedPercent: 100 })])
}, 15_000)

it('退出时取消在途的 agy models，等待进程组退出并清理工作目录', async () => {
  const { home, install } = await setup()
  await install('test "$1" = models || exit 1\n' + hang)
  await mkdir(join(home, 'bin'), { recursive: true })
  await writeFile(join(home, 'bin/_agent-common.sh'), 'role_setting() { :; }\n')
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  const pending = host.bridge.dispatch!.roles!()
  const stopped = await running(home)
  host.app.emit('before-quit', { preventDefault() {} })
  const preventDefault = vi.fn()
  host.app.emit('will-quit', { preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  await pending
  await stopped()
}, 10_000)
