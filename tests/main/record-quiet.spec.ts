import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { groupId } from '../../src/main/project-store.ts'
import { quietDown } from '../../src/main/record-quiet.ts'
import { automation, committeeCase, key, message, standard, thing } from './record-fixture.ts'
import { setup, until } from './groups-fixture.ts'

let root: string, live: string
beforeEach(async () => { root = await realpath(await mkdtemp(join(tmpdir(), 'record-quiet-'))); live = join(root, 'live') })
afterEach(() => rm(root, { recursive: true, force: true }))
async function put(id: string, value: unknown) {
  const path = join(root, id)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value))
}
const read = async (id: string) => JSON.parse(await readFile(join(root, id), 'utf8'))

it('群的登记：没做完的、直接派的、合回到一半的都清掉，准备中的看副本在不在', async () => {
  await mkdir(join(root, 'copies/1/shop'), { recursive: true })
  const here = join(root, 'copies/1/shop'), away = join(root, 'copies/2/shop')
  const index = {
    [key]: { dir: '/shop', session: 's', past: ['p'], models: {}, 以后加的: 1, interrupted: { at: 1, runs: ['a'], delivery: { offset: 0, inputs: [] } }, holding: { offset: 0, inputs: [] }, direct: [{ message: 'm', pid: 3 }] },
    'thing:a': { dir: here, thing: thing({ state: 'preparing', copy: here }) }, 'thing:b': { dir: away, thing: thing({ state: 'preparing', copy: away }) },
    'thing:c': { dir: here, thing: thing({ copy: here, merging: { sha: 'x', branch: 'main' } }) }, 'thing:d': { dir: here, thing: thing({ state: 'merged', copy: here, removing: true }) },
    'thing:e': { dir: here, thing: thing({ copy: here, removing: true }) },
  }
  await put('groups/groups.json', index)
  await quietDown(root, live)
  const after = await read('groups/groups.json')
  expect(after).toEqual({
    [key]: { dir: '/shop', session: 's', past: ['p'], models: {}, 以后加的: 1 },
    'thing:a': { dir: here, thing: thing({ state: 'open', copy: here }) }, 'thing:b': { dir: away, thing: thing({ state: 'failed', copy: away }) },
    'thing:c': { dir: here, thing: thing({ copy: here }) }, 'thing:d': { dir: here, thing: thing({ state: 'merged', copy: here }) },
    // 他点过「不要了」、没删干净的，留着记号他才能再点一次。
    'thing:e': { dir: here, thing: thing({ copy: here, removing: true }) },
  })
  // 「上一份」不能还是恢复之前的样子。
  expect(await read('groups/groups.json.bak')).toEqual(after)
})

it('登记坏了就用旁边那份上一份', async () => {
  await put('groups/groups.json', '{')
  await put('groups/groups.json.bak', { [key]: { dir: '/shop', interrupted: { at: 1, runs: [] } } })
  await quietDown(root, live)
  expect(await read('groups/groups.json')).toEqual({ [key]: { dir: '/shop' } })
})

it('自动开工全部暂停；没查完的核对改成没查，也不会自己再查一遍', async () => {
  const rows = [automation(), automation({ paused: true })], hash = groupId(key)
  await put('groups/automations.json', rows)
  await put(`groups/${hash}.acceptance.json`, { m1: standard([{ id: '1', text: '能搜', state: 'checking' }, { id: '2', text: '能存', from: '整体', state: 'checking' }], { round: 'm1', limited: true }), m9: standard([]) })
  const talk = [message('m1', '做搜索'), message('m2', '再加上保存'), message('m3', '做完了', 'claude', 'summary')]
  await put(`groups/${hash}.jsonl`, talk.map(item => JSON.stringify(item) + '\n').join('') + '{"半行')
  await quietDown(root, live)
  expect((await read('groups/automations.json')).map((row: { rule: { paused: boolean } }) => row.rule.paused)).toEqual([true, true])
  expect(await read(`groups/${hash}.acceptance.json`)).toEqual({
    m1: standard([{ id: '1', text: '能搜', state: 'open' }, { id: '2', text: '能存', from: '整体', state: 'open' }], { round: 'm3' }), m9: standard([]) })
})

it('只取回标准那一份时，对话从现在的记录里读', async () => {
  const hash = groupId(key)
  await put(`groups/${hash}.acceptance.json`, { m1: standard([{ id: '1', text: '能搜', state: 'open' }], { round: 'm2', limited: true }) })
  await put(`live/groups/${hash}.jsonl`, [message('m1', '做搜索'), message('m2', '好了', 'claude', 'summary')].map(item => JSON.stringify(item)).join('\n'))
  await quietDown(root, live)
  expect((await read(`groups/${hash}.acceptance.json`)).m1).toEqual(standard([{ id: '1', text: '能搜', state: 'open' }], { round: 'm2' }))
  expect(existsSync(join(root, 'groups/groups.json'))).toBe(false)
})

it('立项：开工了的先问做到第几阶段，等额度的不自己接着开会，结了项的不问', async () => {
  const started = committeeCase('started'), old = committeeCase('started'), closed = committeeCase('started'), waiting = committeeCase('waiting'), ready = committeeCase('ready')
  const progress = { version: 1, passed: [{ step: 0, at: 1, digest: 'd', lines: [] }], started: { 1: 'u' }, repick: 'old' }
  await put(`committee/${started.id}/case.json`, { ...started, approved: { ...started.approved, progress } })
  await put(`committee/${old.id}/case.json`, old)
  await put(`committee/${closed.id}/case.json`, { ...closed, approved: { ...closed.approved, progress: { ...progress, closedAt: 5 } } })
  await put(`committee/${waiting.id}/case.json`, { ...waiting, lastAttempt: 4, trusted: true, missing: ['codex'] })
  await put(`committee/${ready.id}/case.json`, ready)
  await put('committee/drafts/x', '附件')
  await quietDown(root, live)
  const { repick: _, ...kept } = progress
  expect((await read(`committee/${started.id}/case.json`)).approved.progress).toEqual({ ...kept, confirm: 'restored' })
  expect((await read(`committee/${old.id}/case.json`)).approved.progress).toEqual({ version: 1, passed: [], started: {}, confirm: 'restored' })
  expect((await read(`committee/${closed.id}/case.json`)).approved.progress).toEqual({ ...progress, closedAt: 5 })
  const waited = await read(`committee/${waiting.id}/case.json`)
  expect(waited).toMatchObject({ stage: 'short', missing: ['codex'] })
  expect(waited).not.toHaveProperty('lastAttempt')
  expect(waited).not.toHaveProperty('trusted')
  expect(await read(`committee/${ready.id}/case.json`)).toEqual(ready)
})

it('只取回上线记录：最后一次改成不清楚、记着是取回来的；当时核实过的留着，别的几次不动', async () => {
  const one = (id: string, more: object) => ({ id, kind: 'release', sha: id, agreedAt: 1, startedAt: 1, ...more }), path = `projects/${groupId(key)}/releases.json`
  const first = one('a', { state: 'live', proof: 'version' })
  for (const [last, want] of [
    [{ state: 'live', proof: 'version' }, { state: 'unclear', proof: 'version', restored: true }], [{ state: 'live', proof: 'seen' }, { state: 'unclear', proof: 'seen', restored: true }],
    // 只知道网站能打开的、没成的、核对过没上去的，都不是核实过这一版。
    [{ state: 'live', proof: 'reachable' }, { state: 'unclear', restored: true }], [{ state: 'failed', cause: 'bad', proof: 'version' }, { state: 'unclear', restored: true }],
    // 取回来以后他还没说是哪一版，又取回一次。
    [{ state: 'unclear', proof: 'version', restored: true }, { state: 'unclear', proof: 'version', restored: true }],
    [{ state: 'kept', proof: 'version' }, { state: 'unclear', restored: true }], [{ state: 'running' }, { state: 'unclear', restored: true }],
  ]) {
    await put(path, { version: 1, releases: [first, one('b', last!)] })
    await quietDown(root, live)
    expect(await read(path), JSON.stringify(last)).toEqual({ version: 1, releases: [first, one('b', want!)] })
  }
  for (const value of [{ version: 1, releases: [] }, { version: 2 }, '{']) {
    await put(path, value)
    await quietDown(root, live)
    expect(await readFile(join(root, path), 'utf8')).toBe(typeof value === 'string' ? value : JSON.stringify(value))
  }
})

it('读不出来的那份原样留着，别的照样清', async () => {
  await put('groups/automations.json', '[{')
  await put(`groups/${groupId(key)}.acceptance.json`, 'null')
  await put('groups/groups.json', { [key]: { dir: '/shop', direct: [] } })
  await put(`committee/${randomUUID()}/case.json`, '')
  await quietDown(root, live)
  expect(await readFile(join(root, 'groups/automations.json'), 'utf8')).toBe('[{')
  expect(await readFile(join(root, `groups/${groupId(key)}.acceptance.json`), 'utf8')).toBe('null')
  expect(await read('groups/groups.json')).toEqual({ [key]: { dir: '/shop' } })
})

it.each([
  ['正在核对的', { state: 'checking' as const, doer: ['codex' as const] }],
  ['被用量上限挡住、还没核对的', { state: 'open' as const, doer: ['codex' as const], round: 'm2', limited: true as const }],
])('真的打开恢复过的记录：没有任何助手自己动起来，%s也不核对', async (_, { state, ...rest }) => {
  const s = await setup(), hash = groupId('cg-1'), at = Date.now() - 60_000
  const direct = { message: 'm1', task: '改首页', look: false, files: false, reason: '', agent: 'codex', session: 's-1', at, pid: 1, switched: false }
  const write = async (id: string, value: string) => { await mkdir(dirname(join(s.store, id)), { recursive: true }); await writeFile(join(s.store, id), value) }
  await write('groups.json', JSON.stringify({ 'cg-1': { dir: s.dir, session: 's-1', models: {}, direct: [direct],
    interrupted: { at, runs: [], delivery: { offset: 0, inputs: [{ message: message('m9', '没送到的'), words: '没送到的' }] } } } }))
  await write(hash + '.jsonl', [message('m1', '做搜索', 'me', 'say', at), message('m2', '做完了', 'claude', 'summary', at + 1)].map(item => JSON.stringify(item) + '\n').join(''))
  await write(hash + '.acceptance.json', JSON.stringify({ m1: standard([{ id: '1', text: '能搜', state }], rest) }))
  await mkdir(join(root, 'groups'))
  for (const name of ['groups.json', hash + '.jsonl', hash + '.acceptance.json']) await writeFile(join(root, 'groups', name), await readFile(join(s.store, name)))
  await quietDown(root, live)
  for (const name of ['groups.json', hash + '.acceptance.json']) await writeFile(join(s.store, name), await readFile(join(root, 'groups', name)))
  const groups = s.open()
  await groups.resume()
  await until(() => expect(s.state).toHaveBeenCalled())
  await (groups as unknown as { sweep(): Promise<unknown> }).sweep()
  expect((groups as unknown as { checks: Map<string, unknown> }).checks.size).toBe(0)
  expect(existsSync(join(s.home, 'calls.jsonl'))).toBe(false)
  expect((await s.said(groups)).map(row => row[2])).toEqual(['做搜索', '做完了'])
})
