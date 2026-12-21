import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { parseApiCredits, readApiCredits } from '../../src/main/api-credits.ts'
import { MonitorUsageReader } from '../../src/main/monitor-usage.ts'

const worker = new URL('../../src/main/monitor-usage-worker.ts', import.meta.url)

afterEach(() => {
  vi.unstubAllEnvs()
})

async function tempHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), 'api-credits-'))
  onTestFinished(() => rm(home, { recursive: true, force: true }))
  return home
}

async function writeSummary(home: string, content: unknown): Promise<void> {
  const dir = join(home, 'agent-tools/api')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'summary.json'), typeof content === 'string' ? content : JSON.stringify(content))
}

function validProvider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    state: 'ok',
    grantUSD: 100,
    cycleStart: '2026-04-01',
    expires: '2026-05-01',
    stopAtUSD: 90,
    spentUSD: 12.5,
    oursUSD: 10,
    hermesUSD: 2.5,
    leftUSD: 87.5,
    calls: 42,
    ...overrides,
  }
}

describe('api-credits', () => {
  it('文件不存在时返回 undefined（支持换假 HOME）', async () => {
    const home = await tempHome()
    vi.stubEnv('HOME', home)
    expect(await readApiCredits()).toBeUndefined()
    expect(await readApiCredits(home)).toBeUndefined()
  })

  it('正常解析三家服务商，缺失的可选字段为 null 时省略', async () => {
    const home = await tempHome()
    vi.stubEnv('HOME', home)
    const updatedIso = '2026-04-15T10:30:00Z'
    const now = new Date(2026, 3, 15, 18, 0).getTime()
    await writeSummary(home, {
      updatedAt: updatedIso,
      providers: {
        openai: validProvider({ state: 'ok', grantUSD: 200, leftUSD: 150.25, spentUSD: 49.75, oursUSD: 40, hermesUSD: 9.75, calls: 120 }),
        anthropic: validProvider({ state: 'low', grantUSD: 50, leftUSD: 4.5, spentUSD: 45.5, oursUSD: 45.5, hermesUSD: 0, expires: '2026-04-20', cycleStart: '2026-04-01', calls: 88 }),
        google: validProvider({ state: 'unset', grantUSD: null, leftUSD: null, cycleStart: null, expires: null, stopAtUSD: null, spentUSD: 0, oursUSD: 0, hermesUSD: 0, calls: 0 }),
      },
    })

    const credits = await readApiCredits(undefined, now)
    expect(credits).toEqual([
      {
        provider: 'openai',
        state: 'ok',
        grantUSD: 200,
        leftUSD: 150.25,
        spentUSD: 49.75,
        oursUSD: 40,
        hermesUSD: 9.75,
        expires: '2026-05-01',
        cycleStart: '2026-04-01',
        calls: 120,
        updatedAt: Date.parse(updatedIso),
      },
      {
        provider: 'anthropic',
        state: 'low',
        grantUSD: 50,
        leftUSD: 4.5,
        spentUSD: 45.5,
        oursUSD: 45.5,
        hermesUSD: 0,
        expires: '2026-04-20',
        cycleStart: '2026-04-01',
        calls: 88,
        updatedAt: Date.parse(updatedIso),
      },
      {
        provider: 'google',
        state: 'unset',
        spentUSD: 0,
        oursUSD: 0,
        hermesUSD: 0,
        calls: 0,
        updatedAt: Date.parse(updatedIso),
      },
    ])
    expect(credits?.[2]).not.toHaveProperty('grantUSD')
    expect(credits?.[2]).not.toHaveProperty('leftUSD')
    expect(credits?.[2]).not.toHaveProperty('expires')
    expect(credits?.[2]).not.toHaveProperty('cycleStart')
  })

  it('字段类型不对的那一家丢掉、未知服务商丢掉、损坏数据不抛错', async () => {
    const updatedIso = '2026-04-15T10:00:00Z'
    const now = new Date(2026, 3, 15, 12, 0).getTime()
    const credits = parseApiCredits({
      updatedAt: updatedIso,
      providers: {
        openai: validProvider(),
        // calls 不是整数、state 非法、spentUSD 为字符串等都会把这一家丢掉。
        anthropic: validProvider({ calls: 3.5 }),
        google: validProvider({ spentUSD: '12.5' }),
        deepseek: validProvider(),
        unknown: { state: 'ok' },
      },
    }, now)
    expect(credits?.map(item => item.provider)).toEqual(['openai'])

    // 单个字段类型错误逐一验证不会抛错且丢掉该家。
    for (const bad of [
      { state: 'broken' },
      { grantUSD: '100' },
      { grantUSD: -1 },
      { cycleStart: '2026-02-30' },
      { expires: '2026/05/01' },
      { stopAtUSD: '90' },
      { oursUSD: Number.NaN },
      { hermesUSD: -0.1 },
      { leftUSD: '10' },
      { calls: -1 },
      { lastError: 404 },
    ]) {
      const parsed = parseApiCredits({ updatedAt: updatedIso, providers: { openai: validProvider(bad), google: validProvider() } }, now)
      expect(parsed?.map(item => item.provider), JSON.stringify(bad)).toEqual(['google'])
    }

    const home = await tempHome()
    await writeSummary(home, '{损坏的 JSON')
    expect(await readApiCredits(home, now)).toBeUndefined()
    await writeSummary(home, { updatedAt: 'not-iso', providers: { openai: validProvider() } })
    expect(await readApiCredits(home, now)).toBeUndefined()
  })

  it('expires 早于今天时把 state 改成 expired，当天或未来不变', () => {
    const updatedIso = '2026-04-01T00:00:00Z'
    const today = new Date(2026, 3, 15, 9, 0).getTime()
    const credits = parseApiCredits({
      updatedAt: updatedIso,
      providers: {
        openai: validProvider({ state: 'ok', expires: '2026-04-14' }),
        anthropic: validProvider({ state: 'low', expires: '2026-04-15' }),
        google: validProvider({ state: 'stopped', expires: '2026-04-16' }),
      },
    }, today)

    expect(credits?.map(item => [item.provider, item.state])).toEqual([
      ['openai', 'expired'],
      ['anthropic', 'low'],
      ['google', 'stopped'],
    ])
  })

  it('lastError 和 stopAtUSD 不会送到渲染进程', () => {
    const updatedIso = '2026-04-15T10:00:00Z'
    const now = new Date(2026, 3, 15, 12, 0).getTime()
    const credits = parseApiCredits({
      updatedAt: updatedIso,
      providers: {
        openai: validProvider({ lastError: 'sk-secret-token 401 unauthorized', stopAtUSD: 80 }),
      },
    }, now)

    expect(credits).toHaveLength(1)
    expect(credits?.[0]).not.toHaveProperty('lastError')
    expect(credits?.[0]).not.toHaveProperty('stopAtUSD')
    expect(JSON.stringify(credits)).not.toContain('sk-secret-token')
  })

  it('用量快照带上 apiCredits，文件不存在时不带该字段', async () => {
    const home = await tempHome()
    const reader = new MonitorUsageReader(
      worker,
      home,
      () => ({ text: Promise.resolve('{"entries":[]}'), kill() {} }),
    )
    onTestFinished(() => reader.close())

    const now = new Date(2026, 3, 15, 12, 0).getTime()
    const withoutFile = await reader.read(now, false)
    expect('apiCredits' in withoutFile).toBe(false)

    const updatedIso = '2026-04-15T11:00:00Z'
    await writeSummary(home, {
      updatedAt: updatedIso,
      providers: {
        openai: validProvider({ state: 'ok', lastError: '不应透传' }),
        anthropic: validProvider({ state: 'ok', expires: '2026-04-10' }),
      },
    })

    const withFile = await reader.read(now, false)
    expect(withFile.apiCredits).toEqual([
      {
        provider: 'openai',
        state: 'ok',
        grantUSD: 100,
        leftUSD: 87.5,
        spentUSD: 12.5,
        oursUSD: 10,
        hermesUSD: 2.5,
        expires: '2026-05-01',
        cycleStart: '2026-04-01',
        calls: 42,
        updatedAt: Date.parse(updatedIso),
      },
      {
        provider: 'anthropic',
        state: 'expired',
        grantUSD: 100,
        leftUSD: 87.5,
        spentUSD: 12.5,
        oursUSD: 10,
        hermesUSD: 2.5,
        expires: '2026-04-10',
        cycleStart: '2026-04-01',
        calls: 42,
        updatedAt: Date.parse(updatedIso),
      },
    ])
    expect(JSON.stringify(withFile.apiCredits)).not.toContain('不应透传')
  })
})
