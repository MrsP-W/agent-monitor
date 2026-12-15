import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import { open, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { codexSessionBinding } from '../../src/main/codex-session-binding.ts'
import { currentCodexHome, matchesCodexHome, matchesSessionsHandle, pinCodexHome, pinCodexHomeAsync, sameCodexHome,
  type CodexHomeGrant } from '../../src/main/codex-home-grant.ts'
import { listCodexDirectory } from '../../src/main/codex-session-tree.ts'

vi.mock('node:fs', async original => {
  const fs = await original<typeof import('node:fs')>()
  return { ...fs, statSync: vi.fn(fs.statSync) }
})
vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, stat: vi.fn(fs.stat) }
})

const volume = '11111111-1111-4111-8111-111111111111'
const otherVolume = '21111111-1111-4111-8111-111111111111'

function home() {
  const path = realpathSync(mkdtempSync(join(tmpdir(), 'codex-home-')))
  onTestFinished(() => rmSync(path, { recursive: true, force: true }))
  mkdirSync(join(path, 'sessions'))
  return path
}

function mockVolume(read: (target: string | number) => string | undefined = () => volume) {
  const binding = codexSessionBinding()
  const sync = vi.spyOn(binding, 'volumeUuidSync').mockImplementation(read)
  const asyncRead = vi.spyOn(binding, 'volumeUuid').mockImplementation(async target => read(target))
  onTestFinished(() => { sync.mockRestore(); asyncRead.mockRestore() })
}

// 用 5.22.3 的字段顺序和比较逻辑独立构造预期值。
function legacy(path: string, deviceChanged = false): CodexHomeGrant {
  const sessions = join(path, 'sessions')
  const part = (dir: string) => {
    const info = statSync(dir, { bigint: true })
    return [deviceChanged ? info.dev + 1n : info.dev, info.ino, info.birthtimeNs].join(':')
  }
  return { path, sessions, identity: part(path) + ':' + part(sessions) }
}

async function verify(grant: CodexHomeGrant, valid: boolean, validHandle = valid) {
  expect(currentCodexHome(grant)).toBe(valid)
  expect(await matchesCodexHome(grant)).toBe(valid)
  const listing = listCodexDirectory(grant, '')
  if (validHandle) await expect(listing).resolves.toEqual([])
  else await expect(listing).rejects.toThrow('Codex 目录身份已变更')
}

it.skipIf(process.platform !== 'darwin')('macOS 原生模块通过数据卷上的目录路径和句柄读到同一卷标识', async () => {
  const path = '/System/Volumes/Data/Users'
  const handle = await open(path, 'r')
  try {
    const { dev } = await handle.stat({ bigint: true })
    const binding = codexSessionBinding()
    const uuid = binding.volumeUuidSync(path, dev)
    expect(uuid).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u)
    expect(await binding.volumeUuid(path, dev)).toBe(uuid)
    expect(await binding.volumeUuid(handle.fd, dev)).toBe(uuid)
    expect(await binding.volumeUuid(handle.fd, dev + 1n)).toBeUndefined()
    expect(await binding.volumeUuid(handle.fd, -1n)).toBeUndefined()
  } finally { await handle.close() }
})

it('同步和异步登记均写出 5.22.3 可逐字匹配的身份，并保存两级目录共同的卷标识', async () => {
  mockVolume()
  const path = home(), old = legacy(path)
  const sameIn5223 = (a: CodexHomeGrant, b: CodexHomeGrant) =>
    a.path === b.path && a.sessions === b.sessions && a.identity === b.identity
  for (const grant of [pinCodexHome(path), await pinCodexHomeAsync(path)]) {
    expect(grant.volume).toBe(volume)
    expect(sameIn5223(JSON.parse(JSON.stringify(grant)), old)).toBe(true)
  }
})

it('设备号变化后，两级目录和打开的句柄都属于原卷时授权有效', async () => {
  mockVolume()
  await verify({ ...legacy(home(), true), volume }, true)
})

it.each([otherVolume, undefined])('设备号变化且当前卷不同或无法读取时拒绝目录和句柄（%s）', async current => {
  mockVolume(() => current)
  await verify({ ...legacy(home(), true), volume }, false)
})

it.each([[otherVolume, false], [undefined, true]] as const)('六段身份全等时，卷不同拒绝、暂时读不到卷标识照常认（%s）', async (current, ok) => {
  mockVolume(() => current)
  const old = legacy(home())
  const saved = { ...old, volume }
  expect(sameCodexHome(saved, { ...old, volume: otherVolume })).toBe(false)
  expect(sameCodexHome(old, saved)).toBe(true)
  expect(sameCodexHome(saved, old)).toBe(true)
  await verify(saved, ok)
})

it('带负节点号的目录登记后，读回六段身份仍能核对目录和句柄', async () => {
  const path = home(), info = statSync(path, { bigint: true })
  const logs = statSync(join(path, 'sessions'), { bigint: true })
  info.ino = -1n
  logs.ino = -(2n ** 63n)
  const byPath = (dir: unknown) => dir === path ? info : logs
  vi.mocked(statSync).mockImplementation(byPath)
  vi.mocked(stat).mockImplementation(async dir => byPath(dir))
  onTestFinished(() => { vi.mocked(statSync).mockReset(); vi.mocked(stat).mockReset() })
  mockVolume()
  const grant = JSON.parse(JSON.stringify(pinCodexHome(path)))
  expect(grant.identity.split(':')).toEqual([info.dev, info.ino, info.birthtimeNs, logs.dev, logs.ino, logs.birthtimeNs].map(String))
  expect(await pinCodexHomeAsync(path)).toEqual(grant)
  expect(currentCodexHome(grant)).toBe(true)
  expect(await matchesCodexHome(grant)).toBe(true)
  const handle = await open(grant.sessions, 'r')
  try { expect(await matchesSessionsHandle(grant, logs, handle.fd)).toBe(true) } finally { await handle.close() }
})

it('设备号变化且旧记录没有卷标识时拒绝访问', async () => {
  mockVolume()
  await verify(legacy(home(), true), false)
})

it.each([0, 3])('只有一层设备号变更时，也须同时确认两级目录属于原卷（设备号下标 %i）', async index => {
  const path = home(), grant = legacy(path)
  const parts = grant.identity.split(':')
  parts[index] = String(BigInt(parts[index]!) + 1n)
  grant.identity = parts.join(':')
  mockVolume(target => target === path ? otherVolume : volume)
  await verify(grant, false, index === 0)
  await verify({ ...grant, volume }, false, true)
})

it('没有卷标识时，两级目录设备号均未变的旧记录仍有效', async () => {
  mockVolume(() => undefined)
  const path = home(), old = legacy(path)
  expect(pinCodexHome(path)).toEqual(old)
  expect(await pinCodexHomeAsync(path)).toEqual(old)
  await verify(old, true)
})

it.each(['主目录', 'sessions'])('只有%s属于另一个卷时，不登记卷标识，也不接受变化的设备号', async changed => {
  const path = home()
  const otherPath = changed === '主目录' ? path : join(path, 'sessions')
  mockVolume(target => (typeof target === 'number' ? join(path, 'sessions') : target) === otherPath ? otherVolume : volume)
  expect(pinCodexHome(path).volume).toBeUndefined()
  expect((await pinCodexHomeAsync(path)).volume).toBeUndefined()
  await verify({ ...legacy(path, true), volume }, false, changed === '主目录')
})

it('路径核验通过后，读取日志仍单独核对已打开句柄的卷', async () => {
  mockVolume(target => typeof target === 'number' ? otherVolume : volume)
  await verify({ ...legacy(home(), true), volume }, true, false)
})

it.each([1, 2, 4, 5])('即使卷相同，节点号或创建时间变化也会失效（第 %i 项下标）', async index => {
  mockVolume()
  const grant = { ...legacy(home(), true), volume }
  const parts = grant.identity.split(':')
  parts[index] = String(BigInt(parts[index]!) + 1n)
  await verify({ ...grant, identity: parts.join(':') }, false, index < 3)
})

it('同时绑定两条真实路径', () => {
  const grant = legacy(home())
  expect(sameCodexHome(grant, { ...grant, path: grant.path + '-old' })).toBe(false)
  expect(sameCodexHome(grant, { ...grant, sessions: grant.sessions + '-old' })).toBe(false)
})

it('空身份、四段、额外前后缀、空段和非整数都失效，即使句柄的节点号与创建时间匹配', async () => {
  mockVolume()
  const grant = { ...legacy(home()), volume }
  const parts = grant.identity.split(':')
  for (const identity of ['', [parts[1], parts[2], parts[4], parts[5]].join(':'), '0:' + grant.identity,
    grant.identity + ':0', ['', ...parts.slice(1)].join(':'), ['x', ...parts.slice(1)].join(':'),
    [...parts.slice(0, 3), '1.5', ...parts.slice(4)].join(':')]) {
    const invalid = { ...grant, identity }
    expect(sameCodexHome(invalid, invalid)).toBe(false)
    await verify(invalid, false)
  }
})
