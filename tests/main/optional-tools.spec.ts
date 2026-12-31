import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ChatCli } from '../../src/main/chat-cli.ts'
import * as loginShell from '../../src/main/login-shell-environment.ts'
import { proxyKeys } from '../../src/main/login-shell-environment.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

async function fixtureHome() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'monitor-install-')))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  return root
}

it('安装状态接口只返回布尔值；Harness 应用删了、只剩旧配置时不显示模型设置，配置自己带齐文件的照样显示', async () => {
  const home = await fixtureHome()
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  expect(await host.installations()).toEqual({ harness: false, assistantExecutable: false })
  for (const name of ['.credentials.yaml', 'cordis.patch.yml', '.env', 'profiles/desktop/cordis.patch.yml', 'profiles/desktop/package.json', 'profiles/desktop/.env']) {
    const path = join(home, '.dsh', name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, '')
    expect(await host.installations(), name).toEqual({ harness: false, assistantExecutable: false })
    await rm(path)
  }
  const profile = join(home, '.dsh/profiles/desktop/package.json')
  await writeFile(profile, JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }))
  expect((await host.installations()).harness, '用到的文件在已经删掉的应用里').toBe(false)
  await writeFile(profile, JSON.stringify({ dsh: { profile: { bundles: [] } } }))
  expect((await host.installations()).harness, '没有一项能改').toBe(false)
  await writeFile(profile, JSON.stringify({ dsh: { profile: { bundles: ['own'] } } }))
  const own = join(dirname(profile), 'node_modules/own')
  await mkdir(own, { recursive: true })
  await writeFile(join(own, 'package.json'), JSON.stringify({ name: 'own', dsh: { bundle: { patch: 'patch.yml' } } }))
  await writeFile(join(own, 'patch.yml'), '- id: llm\n  name: llm\n')
  expect((await host.installations()).harness, '自己带齐了').toBe(true)
  // 上层目录是链接的不跟过去看。
  await rename(join(home, '.dsh/profiles'), join(home, '别处'))
  await symlink(join(home, '别处'), join(home, '.dsh/profiles'))
  expect((await host.installations()).harness, '目录是链接').toBe(false)
  await rm(join(home, '.dsh'), { recursive: true })
  expect(await host.installations()).toEqual({ harness: false, assistantExecutable: false })
  await mkdir(join(home, '.local/bin'), { recursive: true })
  await writeFile(join(home, '.local/bin/agy'), '', { mode: 0o755 })
  expect(await host.installations()).toEqual({ harness: false, assistantExecutable: true })
})

it('仅安装 Harness 应用时也启用模型设置，同名的其他应用不算', async () => {
  const home = await fixtureHome()
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  for (const root of [home, join(home, '系统')]) {
    const manifest = join(root, 'Applications/DeepSeek Harness.app/Contents/Resources/app.asar/package.json')
    await mkdir(dirname(manifest), { recursive: true })
    await writeFile(manifest, JSON.stringify({ name: 'other' }))
    expect((await host.installations()).harness).toBe(false)
    await writeFile(manifest, JSON.stringify({ name: '@deepseek-ai/dsh-desktop' }))
    expect((await host.installations()).harness).toBe(true)
    await rm(manifest)
  }
})

it.each(['codex', 'claude'] as const)('%s 按安装优先级发现命令，多跳链接的中间目录和登录 Shell PATH 都进入环境', async agent => {
  const home = await fixtureHome()
  const system = join(home, '系统')
  const loginDir = join(home, '登录/bin')
  const probe = vi.spyOn(loginShell, 'probeLoginShell').mockResolvedValue({ inspected: true, values: { PATH: '/bin:' + loginDir } })
  onTestFinished(() => probe.mockRestore())
  const cli = new ChatCli(home, Object.fromEntries(proxyKeys.map(key => [key, ''])), system)
  const common = [join(home, '.local/bin'), join(system, 'opt/homebrew/bin'), join(system, 'usr/local/bin')]
  const dirs = [...common]
  if (agent === 'claude') {
    dirs.splice(1, 0, join(home, '.claude/local'))
    dirs.unshift(join(home, 'Library/Application Support/Claude/claude-code/2.1.0/test/claude.app/Contents/MacOS'))
  }
  const nodeDir = join(home, '.nvm/versions/node/test/bin')
  await mkdir(nodeDir, { recursive: true })
  await symlink(process.execPath, join(nodeDir, 'node'))
  const packageDir = join(home, 'lib/node_modules', agent, 'bin')
  await mkdir(packageDir, { recursive: true })
  const binary = join(packageDir, agent + '.js')
  await symlink(binary, join(nodeDir, agent))
  const reply = agent === 'codex' ? 'Logged in using ChatGPT' : '{"loggedIn":true,"apiProvider":"firstParty","authMethod":"claude.ai"}'
  await writeFile(binary, '#!/usr/bin/env node\nconsole.log(' + JSON.stringify(reply) + ')\n', { mode: 0o755 })
  const shimDir = join(home, '命令')
  await mkdir(shimDir)
  await symlink(join(nodeDir, agent), join(shimDir, agent))
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true })
    await symlink(join(shimDir, agent), join(dir, agent))
  }
  for (const dir of dirs) {
    const found = await cli.available(agent, home, home)
    expect(found.binary?.path).toBe(binary)
    expect(found.state.available).toBe(true)
    expect(found.env?.PATH?.split(':')).toEqual([...new Set([dir, shimDir, nodeDir, packageDir, '/bin', loginDir, ...common, '/usr/bin', '/usr/sbin', '/sbin'])])
    expect(await cli.hasAssistantExecutable()).toBe(true)
    await rm(join(dir, agent))
  }
  expect(await cli.discover(agent)).toBeUndefined()
  expect(await cli.hasAssistantExecutable()).toBe(false)
})

it('用户目录里有跑不起来的 Claude 脚本时优先使用桌面版', async () => {
  const home = await fixtureHome()
  const cli = new ChatCli(home, {}, join(home, '系统'))
  const probe = vi.spyOn(loginShell, 'probeLoginShell').mockResolvedValue({ inspected: false, values: { PATH: '/失败/bin' } })
  onTestFinished(() => probe.mockRestore())
  const desktop = join(home, 'Library/Application Support/Claude/claude-code/1.0.0/test/claude.app/Contents/MacOS/claude')
  const user = join(home, '.local/bin/claude')
  await mkdir(dirname(user), { recursive: true })
  await mkdir(dirname(desktop), { recursive: true })
  await writeFile(user, '#!/不存在的解释器\n', { mode: 0o755 })
  await writeFile(desktop, `#!/bin/sh\necho '{"loggedIn":true,"apiProvider":"firstParty","authMethod":"claude.ai"}'\n`, { mode: 0o755 })
  const result = await cli.available('claude', home)
  expect(result.binary?.path).toBe(desktop)
  expect(result.state.available).toBe(true)
  expect(result.env?.PATH).not.toContain('/失败/bin')
})

it.each(['Codex', 'Antigravity'])('仅有 %s 桌面程序时也能识别，系统和用户应用目录均有效', async name => {
  const home = await fixtureHome()
  const system = join(home, '系统')
  const probe = vi.spyOn(loginShell, 'probeLoginShell').mockResolvedValue({ inspected: true, values: { PATH: '' } })
  onTestFinished(() => probe.mockRestore())
  const cli = new ChatCli(home, {}, system)
  for (const root of [home, system]) {
    probe.mockClear()
    const executable = join(root, 'Applications', name + '.app', 'Contents/MacOS', name)
    await mkdir(dirname(executable), { recursive: true })
    await writeFile(executable, '', { mode: 0o755 })
    expect(await cli.hasAssistantExecutable()).toBe(true)
    expect(probe).not.toHaveBeenCalled()
    await rm(executable)
    expect(await cli.hasAssistantExecutable()).toBe(false)
  }
})

it('空主目录和各家的空会话目录经预加载接口返回不同的发现状态', async () => {
  const home = await fixtureHome()
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  const statuses = { codex: 'missing', claude: 'missing', antigravity: 'missing' }
  expect(await host.bridge.files()).toEqual([])
  expect(await host.bridge.health()).toMatchObject(statuses)
  for (const [agent, dir] of [['codex', '.codex/sessions'], ['claude', '.claude/projects'],
    ['antigravity', '.gemini/antigravity/brain'], ['antigravity', '.gemini/antigravity-cli/brain']] as const) {
    await mkdir(join(home, dir), { recursive: true })
    expect(await host.bridge.files()).toEqual([])
    expect(await host.bridge.health()).toMatchObject({ ...statuses, [agent]: 'ok' })
    await rm(join(home, dir), { recursive: true })
  }
})

it('命令所在目录本身是链接、链接写的是相对上级路径时仍找得到命令', async () => {
  const home = await fixtureHome()
  // ~/.local/bin → ~/dotfiles/bin，codex → ../lib/codex：按字面拼出的 ~/.local/lib/codex 不存在，系统按真实目录解析能找到。
  await mkdir(join(home, 'dotfiles/bin'), { recursive: true })
  await mkdir(join(home, 'dotfiles/lib'), { recursive: true })
  await mkdir(join(home, '.local'), { recursive: true })
  await symlink(join(home, 'dotfiles/bin'), join(home, '.local/bin'))
  const binary = join(home, 'dotfiles/lib/codex')
  await writeFile(binary, '#!/bin/sh\n', { mode: 0o755 })
  await symlink('../lib/codex', join(home, 'dotfiles/bin/codex'))
  const cli = new ChatCli(home, {}, join(home, '系统'))
  expect((await cli.discover('codex'))?.path).toBe(binary)
})

it.each(['codex', 'claude'] as const)('固定目录没有 %s 时从登录 Shell PATH 发现 env node 脚本并运行，固定目录命中时不探测 Shell', async agent => {
  const home = await fixtureHome()
  const system = join(home, '系统')
  const nodeDir = join(home, '.nvm/versions/node/test/bin')
  const toolDir = join(home, 'pnpm/bin')
  await mkdir(nodeDir, { recursive: true })
  await mkdir(toolDir, { recursive: true })
  await symlink(process.execPath, join(nodeDir, 'node'))
  const reply = agent === 'codex' ? 'Logged in using ChatGPT' : '{"loggedIn":true,"apiProvider":"firstParty","authMethod":"claude.ai"}'
  const script = join(toolDir, agent)
  await writeFile(script, `#!/usr/bin/env node\nif (process.env.EXTRA_SECRET !== undefined) process.exit(2)\nconsole.log(${JSON.stringify(reply)})\n`, { mode: 0o755 })
  const probe = vi.spyOn(loginShell, 'probeLoginShell').mockResolvedValue({
    inspected: true,
    values: { PATH: `:${nodeDir}:.:relative/bin:${toolDir}`, EXTRA_SECRET: '不应透传' },
  })
  onTestFinished(() => probe.mockRestore())
  const cli = new ChatCli(home, Object.fromEntries(proxyKeys.map(key => [key, ''])), system)
  expect((await cli.discover(agent))?.path).toBe(script)
  expect(await cli.hasAssistantExecutable()).toBe(true)
  const found = await cli.available(agent, home, home)
  expect(found.binary?.path).toBe(script)
  expect(found.state).toEqual({ agent, available: true })
  expect(found.env?.PATH?.split(':')).toEqual(expect.arrayContaining([toolDir, nodeDir]))
  expect(found.env).not.toHaveProperty('EXTRA_SECRET')

  // 固定目录命中时优先返回且不再探测登录 Shell。
  const fixed = join(home, '.local/bin', agent)
  await mkdir(dirname(fixed), { recursive: true })
  await writeFile(fixed, '#!/bin/sh\n', { mode: 0o755 })
  probe.mockClear()
  expect((await cli.discover(agent))?.path).toBe(fixed)
  expect(await cli.hasAssistantExecutable()).toBe(true)
  expect(probe).not.toHaveBeenCalled()
})

it('登录 Shell PATH 中的空项、相对路径和无执行权限文件被忽略，已查目录不重复查，探测失败报未安装', async () => {
  const home = await fixtureHome()
  const system = join(home, '系统')
  const fixedDir = join(home, '.local/bin')
  const nonExecDir = join(home, '无权限/bin')
  const toolDir = join(home, 'volta/bin')
  await mkdir(nonExecDir, { recursive: true })
  await mkdir(toolDir, { recursive: true })
  await writeFile(join(nonExecDir, 'codex'), '#!/bin/sh\n', { mode: 0o644 })
  const tool = join(toolDir, 'codex')
  await writeFile(tool, '#!/bin/sh\n', { mode: 0o755 })
  const relToolDir = relative(process.cwd(), toolDir)
  expect(relToolDir.startsWith('/')).toBe(false)

  const probe = vi.spyOn(loginShell, 'probeLoginShell')
  onTestFinished(() => probe.mockRestore())
  const cli = new ChatCli(home, {}, system)

  probe.mockResolvedValue({ inspected: true, values: { PATH: `::.:${relToolDir}:./bin:../bin:${nonExecDir}` } })
  expect(await cli.discover('codex')).toBeUndefined()
  expect(await cli.available('codex', home)).toEqual({ state: { agent: 'codex', available: false, problem: 'not-installed' } })
  expect(await cli.hasAssistantExecutable()).toBe(false)

  probe.mockResolvedValue({ inspected: false, values: { PATH: toolDir } })
  expect(await cli.discover('codex')).toBeUndefined()
  expect(await cli.available('codex', home)).toEqual({ state: { agent: 'codex', available: false, problem: 'not-installed' } })
  expect(await cli.hasAssistantExecutable()).toBe(false)

  probe.mockResolvedValue({ inspected: true, values: { PATH: `${fixedDir}/:${nonExecDir}:${toolDir}:${toolDir}/` } })
  const check = vi.spyOn(cli as unknown as { executable(path: string): Promise<unknown> }, 'executable')
  expect((await cli.discover('codex'))?.path).toBe(tool)
  expect(check.mock.calls.filter(([path]) => path === join(fixedDir, 'codex'))).toHaveLength(1)
})
