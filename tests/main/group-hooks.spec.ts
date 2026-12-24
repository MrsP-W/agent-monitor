import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Groups, GroupsOptions } from '../../src/main/groups.ts'
import { setup, until } from './groups-fixture.ts'

/** 助手每次动手前来问的，漏答一条，那一步就要干等十分钟。真的群，Claude 用假命令顶替。 */
const key = 'cg-1'
const tools = ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'Agent', 'Task', 'Read', 5, undefined]
// 参数写坏的、缺的、类型不对的都来一遍。
const inputs = [undefined, null, {}, [], '字', 7, { command: 5 }, { command: 'codex-worker . "改"' }, { command: "echo '没关上" }, { command: 'git push' }, { file_path: 5 }, { file_path: '\0' }, { file_path: '../../x' }, { notebook_path: {} }, { prompt: 7, subagent_type: [] }]
const asks = (from: string) => tools.flatMap((tool_name, t) => inputs.map((tool_input, i) => ({ type: 'control_request', request_id: `${from}-${t}-${i}`,
  request: { subtype: 'hook_callback', input: { hook_event_name: 'PreToolUse', tool_name, tool_input, tool_use_id: `u-${from}-${t}-${i}`, ...(i % 3 === 0 && { agent_id: '帮手' }), ...(i % 4 === 0 && { cwd: 5 }) } } })))
const ask = (live: { child: { stdout: NodeJS.EventEmitter } }, rows: object[]) => { live.child.stdout.emit('data', rows.map(row => JSON.stringify(row)).join('\n') + '\n') }
const answered = async (dir: string) => existsSync(join(dir, '答复')) ? (await readFile(join(dir, '答复'), 'utf8')).trim().split('\n').map(line => JSON.parse(line).request_id as string) : []
const options = (groups: Groups) => Reflect.get(groups, 'options') as { -readonly [K in keyof GroupsOptions]: GroupsOptions[K] }
/** 上线和用量上限都接上，动手前要多核对的几步才走得到。 */
const connect = (groups: Groups) => {
  options(groups).releases = { steps: async () => ['sh 上线.sh'], busy: () => false } as unknown as GroupsOptions['releases']
  options(groups).limits = { allow: async () => ({ state: 'ok' }) } as unknown as GroupsOptions['limits']
}
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=测试', '-c', 'user.email=test@example.com', ...args], { cwd: dir, stdio: 'pipe' })

it.each(['动手做', '只看不改', '另开的一件', '另开的一件，只看不改', '另开的一件，自动开工'])('动手前来问的每一条都有回话，参数写坏的也有，一条不多一条不少：%s', async how => {
  const at = await setup(), groups = at.open(), rows = asks('甲'), look = how.includes('只看不改')
  connect(groups)
  let id = key
  if (how.startsWith('另开')) {
    git(at.dir, 'init', '-q', '-b', 'main'); git(at.dir, 'commit', '-q', '--allow-empty', '-m', '开始')
    const opened = await groups.openThing(key, '一直干', [], look)
    if (opened.state !== 'ok') throw new Error(opened.state)
    id = opened.key
  } else expect(await groups.say(key, '一直干', undefined, [], look)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const live = groups['live'].get(id)!
  if (how.endsWith('自动开工')) Reflect.set(live, 'auto', { ...live.entry.thing, auto: '规则' })
  ask(live, rows)
  await until(async () => expect((await answered(live.dir)).toSorted()).toEqual(rows.map(row => row.request_id).toSorted()))
})

it.each(['上线步骤读不出来', '用量上限算不出来', '群的登记读不出来', '标准存不上'])('核对的时候出错，也有回话，后面来问的照样答：%s', async what => {
  const at = await setup(), groups = at.open(), rows = asks('甲')
  connect(groups)
  await groups.say(key, '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const live = groups['live'].get(key)!, broken = async () => { throw new Error('读不出来') }
  if (what === '上线步骤读不出来') options(groups).releases!.steps = broken
  if (what === '用量上限算不出来') options(groups).limits!.allow = broken
  if (what === '群的登记读不出来') vi.spyOn(groups as unknown as { index(): Promise<never> }, 'index').mockImplementation(broken)
  if (what === '标准存不上') vi.spyOn(groups as unknown as { book(): Promise<never> }, 'book').mockImplementation(broken)
  ask(live, rows)
  await until(async () => expect((await answered(at.dir)).toSorted()).toEqual(rows.map(row => row.request_id).toSorted()))
  vi.restoreAllMocks()
  const more = asks('乙').slice(0, 5)
  ask(live, more)
  await until(async () => expect(await answered(at.dir)).toHaveLength(rows.length + more.length))
})
