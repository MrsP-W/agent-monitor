import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { Groups } from '../../src/main/groups.ts'
import { agreeSteps } from '../../src/main/project-commands.ts'
import { groupId, ProjectStore, type CheckResult, type ProjectRecords, type Release } from '../../src/main/project-store.ts'

let root: string, store: ProjectStore
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'project-store-')); store = new ProjectStore(root) })
afterEach(() => rm(root, { recursive: true, force: true }))

const group = 'dir:/books', at = 1_790_000_000_000, sha = 'a'.repeat(40), digest = 'b'.repeat(64)
const file = (which: string) => join(root, which === 'reminders' ? 'reminders.json' : `projects/${groupId(group)}/${which}.json`)
async function put(which: string, value: unknown) {
  await mkdir(dirname(file(which)), { recursive: true })
  await writeFile(file(which), typeof value === 'string' ? value : JSON.stringify(value))
}
const read = (which: keyof ProjectRecords) => which === 'reminders' ? store.read(null, which) : store.read(group, which)
const release: Release = { id: 'r-1', kind: 'release', sha, version: at, head: sha, digest, agreedAt: at, state: 'agreed' }
const check: CheckResult = { id: 'c-1', tree: sha, commands: digest, at, tookMs: 5, state: 'passed', tail: '' }
const commands = agreeSteps({ version: 1, check: { run: 'npm test', say: '跑一遍' } }, ['check'], at)

/** 每一项都填上的样子。 */
const full: ProjectRecords = {
  settings: { version: 1, commands, site: { url: 'https://example.com', on: true, at }, limits: { day: 5, task: 3 }, extra: { day: { date: '2026-01-02', tokens: 0 }, tasks: { one: 4 }, put: ['day'] } },
  releases: { version: 1, releases: [
    { ...release, from: sha, state: 'live', proof: 'version', carry: { '设置.env': digest }, tell: '页脚有新日期', startedAt: at, endedAt: at, tail: '好了' },
    { ...release, id: 'r-2', kind: 'rollback', state: 'failed', cause: 'stopped', reachable: false }, { ...release, id: 'r-3', state: 'running', process: { pid: 9, startedAt: at, doing: 'run' } },
    { ...release, id: 'r-4', state: 'live', proof: 'reachable', blind: true }] },
  checks: { version: 1, checks: [check, { ...check, id: 'c-2', state: 'unrun', tail: '少了东西' }] },
  patrol: { version: 1, of: at, asked: at, last: { at, state: 'unknown', why: '电脑没有联网', from: at }, outage: { id: 'o-1', since: at, told: at, thing: 'thing:1' }, gaps: [{ from: 1, to: 2 }], log: [{ at, state: 'down', why: '没有回应' }] },
  reminders: { version: 1, items: { 'ask:1': { since: at, times: 2, last: at }, 'ask:2': { since: at, times: 0 } } },
}
const kinds = Object.keys(full) as (keyof ProjectRecords)[]

it('项目编号和群记录的文件名用同一个算法', () => {
  const keyHash = (Groups.prototype as unknown as { keyHash(key: string): string }).keyHash
  for (const key of [group, 'thing:1', '中文']) expect(groupId(key)).toBe(keyHash(key))
})

it.each(kinds)('%s：没有、写全了、坏了、版本更新，四种都认得', async which => {
  expect(await read(which)).toEqual({ state: 'missing' })
  await put(which, full[which])
  expect(await read(which)).toEqual({ state: 'ok', value: full[which] })
  for (const bad of ['', '{', '[]', 'null', { ...full[which], version: 2 }, { ...full[which], version: undefined }]) {
    await put(which, bad)
    const before = await readFile(file(which), 'utf8')
    const result = await read(which)
    expect(result).toEqual({ state: 'broken', id: file(which).slice(root.length + 1), what: expect.stringMatching(/\S/u), effect: expect.stringMatching(/。$/u) })
    // 坏了的多半就是存网址的那一份，分不出该叫上线还是交付：要写就两个都写。
    const said = JSON.stringify(result)
    expect(said.includes('上线'), said).toBe(said.includes('交付'))
    // 坏的不当成空的接着写。
    let ran = false
    const change = () => { ran = true }
    expect(await (which === 'reminders' ? store.update(null, which, change) : store.update(group, which, change))).toEqual(result)
    expect(ran).toBe(false)
    expect(await readFile(file(which), 'utf8')).toBe(before)
  }
  expect(await readdir(dirname(file(which)))).toEqual([`${which}.json`])
})

it.each<[Exclude<keyof ProjectRecords, 'reminders'>, unknown]>([
  ['settings', { version: 1, commands: { check: { ...commands.check, run: 'rm -rf .' } } }],
  ['settings', { version: 1, commands: { deploy: commands.check } }],
  ['settings', { version: 1, site: { url: 'file:///etc/hosts', on: true, at } }],
  ['settings', { version: 1, site: { url: 'https://a:b@example.com', on: true, at } }],
  ['settings', { version: 1, limits: { day: -1 } }],
  ['settings', { version: 1, extra: { tasks: { one: '4' } } }],
  ['settings', { version: 1, extra: { put: 'day' } }],
  ['releases', { version: 1, releases: [{ ...release, id: '../../x' }] }],
  ['releases', { version: 1, releases: [{ ...release, sha: '--force' }] }],
  ['releases', { version: 1, releases: [{ ...release, digest: undefined }] }],
  ['releases', { version: 1, releases: [{ ...release, head: undefined }] }],
  ['releases', { version: 1, releases: [{ ...release, version: '1' }] }],
  ['releases', { version: 1, releases: [{ ...release, carry: { '设置.env': '不是摘要' } }] }],
  ['releases', { version: 1, releases: [{ ...release, process: { pid: 9, startedAt: at, doing: 'look at' } }] }],
  ['releases', { version: 1, releases: [{ ...release, state: 'live', cause: 'bad' }] }],
  ['releases', { version: 1, releases: [release, release] }],
  ['checks', { version: 1, checks: [{ ...check, state: 'ok' }] }],
  ['patrol', { version: 1, gaps: [], log: [{ at, state: 'unknown' }] }],
  ['patrol', { version: 1, log: [] }],
])('%s 里有一处不对，整份停用：%j', async (which, value) => {
  await put(which, value)
  expect(await store.read(group, which)).toMatchObject({ state: 'broken' })
})

it('一份坏了，别的照常能用', async () => {
  await put('settings', '{')
  expect(await store.read(group, 'releases')).toEqual({ state: 'missing' })
  expect(await store.update(group, 'releases', value => { value.releases.push(release) })).toMatchObject({ state: 'ok' })
})

it('文件读不了也是坏了，不当成没有', async () => {
  await mkdir(file('checks'), { recursive: true })
  expect(await store.read(group, 'checks')).toMatchObject({ state: 'broken' })
})

it('第一次改从默认值开始；没改动就不写；只有自己能看', async () => {
  await store.update(group, 'patrol', () => {})
  expect(await store.read(group, 'patrol')).toEqual({ state: 'missing' })
  expect(await store.update(group, 'settings', value => { value.limits = { day: 7 } })).toEqual({ state: 'ok', value: { version: 1, limits: { day: 7 } } })
  expect((await stat(file('settings'))).mode & 0o777).toBe(0o600)
  expect((await stat(dirname(file('settings')))).mode & 0o777).toBe(0o700)
  expect((await stat(join(root, 'projects'))).mode & 0o777).toBe(0o700)
})

it('同时改同一份，一个接一个，谁也不丢；几个项目各写各的', async () => {
  await Promise.all(Array.from({ length: 20 }, (_, n) => store.update(group, 'releases', value => { value.releases.push({ ...release, id: `r-${n}` }) })))
  const result = await store.read(group, 'releases')
  expect(result.state === 'ok' && result.value.releases.map(item => item.id)).toEqual(Array.from({ length: 20 }, (_, n) => `r-${n}`))
  expect(await store.read('dir:/other', 'releases')).toEqual({ state: 'missing' })
})

it('改成了不对的样子不存，说得出来；后面的照常排', async () => {
  const bad = store.update(group, 'settings', value => { value.limits = { day: Number.NaN } })
  const good = store.update(group, 'settings', value => { value.limits = { task: 1 } })
  await expect(bad).rejects.toThrow('settings.json')
  expect(await good).toEqual({ state: 'ok', value: { version: 1, limits: { task: 1 } } })
})

it('没存上要让点的人知道，原来的那份不动', async () => {
  await store.update(group, 'settings', value => { value.limits = { day: 1 } })
  await chmod(dirname(file('settings')), 0o500)
  try {
    await expect(store.update(group, 'settings', value => { value.limits = { day: 2 } })).rejects.toThrow()
  } finally { await chmod(dirname(file('settings')), 0o700) }
  expect(await store.read(group, 'settings')).toMatchObject({ value: { limits: { day: 1 } } })
})

it('检查结果和巡检变化各留最近 50 次，上线记录每一次都留', async () => {
  const many = Array.from({ length: 60 }, (_, n) => n)
  await store.update(group, 'checks', value => { value.checks = many.map(n => ({ ...check, id: `c-${n}` })) })
  await store.update(group, 'patrol', value => { value.log = many.map(n => ({ at: n, state: 'ok' })) })
  await store.update(group, 'releases', value => { value.releases = many.map(n => ({ ...release, id: `r-${n}` })) })
  const [checks, patrol, releases] = await Promise.all([store.read(group, 'checks'), store.read(group, 'patrol'), store.read(group, 'releases')])
  expect(checks.state === 'ok' && [checks.value.checks.length, checks.value.checks[0]!.id]).toEqual([50, 'c-10'])
  expect(patrol.state === 'ok' && [patrol.value.log.length, patrol.value.log[0]!.at]).toEqual([50, 10])
  expect(releases.state === 'ok' && releases.value.releases.length).toBe(60)
})
