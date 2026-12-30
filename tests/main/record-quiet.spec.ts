import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { groupId } from '../../src/main/project-store.ts'
import { quietDown } from '../../src/main/record-quiet.ts'
import { automation, committeeCase, key, message, standard, thing } from './record-fixture.ts'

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

it('那时删到一半的项目：整个回来，不接着删', async () => {
  await put('groups/groups.json', { [key]: { dir: '/shop', models: {}, removing: { cases: ['1'] } } })
  await quietDown(root, live)
  expect(await read('groups/groups.json')).toEqual({ [key]: { dir: '/shop', models: {} } })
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

it('恢复立项时保留交接，等额度的停住，不自己接着开会', async () => {
  const started = committeeCase('started'), waiting = committeeCase('waiting'), ready = committeeCase('ready')
  started.approved!.handoff = { openedAt: 4, session: 'claude:会话' }
  await put(`committee/${started.id}/case.json`, started)
  await put(`committee/${waiting.id}/case.json`, { ...waiting, lastAttempt: 4, trusted: true, missing: ['codex'] })
  await put(`committee/${ready.id}/case.json`, ready)
  await put('committee/drafts/x', '附件')
  await quietDown(root, live)
  expect(await read(`committee/${started.id}/case.json`)).toEqual(started)
  const waited = await read(`committee/${waiting.id}/case.json`)
  expect(waited).toMatchObject({ stage: 'preparing', paused: true, trouble: true })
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
