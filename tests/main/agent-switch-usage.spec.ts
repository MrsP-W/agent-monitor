import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import type { ProjectUsage } from '../../src/shared/project-usage.ts'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

it('统计项目用量时把一家助手关掉又打开：等着的那次按打开后的重算，不少这一家', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-switch-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const row = (id: string) => JSON.stringify({ type: 'assistant', timestamp: new Date().toISOString(), cwd: '/work/' + id, requestId: id, message: { id, model: 'claude', usage: { input_tokens: 10, output_tokens: 0 } } }) + '\n'
  for (let index = 0; index < 60; index++) {
    const dir = join(home, '.claude/projects', '项目' + index)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '一.jsonl'), row('第' + index))
  }
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  const read = () => host.invoke('monitor:usage', 'projects') as Promise<ProjectUsage>
  const all = (await read()).sessions.length
  expect(all).toBe(60)
  let covered = 0
  for (let times = 0; times < 12; times++) {
    const first = read()
    await host.invoke('monitor:settings', 'claude', false)
    let settled = false
    const waiting = read().finally(() => { settled = true })
    await new Promise(done => setTimeout(done, times % 4))
    await host.invoke('monitor:settings', 'claude', true)
    await new Promise(done => setImmediate(done))
    // 关着的时候就统计完了的，本来就不该有它，不算这种情形。
    if (settled) await Promise.all([first, waiting])
    else { covered++; expect([(await first).sessions.length, (await waiting).sessions.length], '第 ' + (times + 1) + ' 遍').toEqual([all, all]) }
    expect((await read()).sessions.length).toBe(all)
  }
  expect(covered, '至少碰上一次统计途中打开').toBeGreaterThan(0)
})
