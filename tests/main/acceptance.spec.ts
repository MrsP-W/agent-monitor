import { execFileSync } from 'node:child_process'
import fs, { mkdir, readFile, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { command } from '../command.ts'
import { ReadOnlyProcess } from '../../src/main/committee-run.ts'
import * as changes from '../../src/main/changes.ts'
import * as automations from '../../src/main/automations.ts'
import { AcceptanceBook, TaskCheck, codeState, edits, fileProof, writer, writers } from '../../src/main/acceptance.ts'
import { observedCommand, observedOutcome } from '../../src/main/observed-command.ts'
import { parseSpeech, type GroupsOptions } from '../../src/main/groups.ts'
import { GroupLogUsage } from '../../src/main/log-usage.ts'
import { taskParts } from '../../src/shared/group-tasks.ts'
import { setup, until } from './groups-fixture.ts'
import { humanText } from '../../src/renderer/workbench/monitor/fold.ts'

const events = (...rows: unknown[]) => '事件：' + JSON.stringify(rows)
const end = { type: 'result', subtype: 'success' }
const hook = (id: string, tool_name = 'Edit', command = '') => ({ type: 'control_request', request_id: id,
  request: { subtype: 'hook_callback', input: { hook_event_name: 'PreToolUse', tool_name, tool_input: { command }, agent_id: '子' } } })
const key = 'cg-1'
/** 发话时自带的编号要是标准格式，别的不收。 */
const sayId = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports() })

function git(at: { dir: string; home: string }, ...args: string[]) {
  execFileSync('git', ['-c', 'user.name=测试', '-c', 'user.email=test@users.noreply.github.com', '-c', 'commit.gpgSign=false', ...args],
    { cwd: at.dir, env: { HOME: at.home, PATH: process.env.PATH } })
}

it('认两种标签，立项书编号不占字数，略过超长和第六条', () => {
  const long = '好'.repeat(60)
  expect(parseSpeech('【分工】目标：结算\n- Codex：改金额\n- 标准：' + long + '（立项书 1）\n- 标准：' + long + '长\n【标准】\n- 甲\n- 乙\n- 丙\n- 丁\n- 戊\n- 己'))
    .toEqual([{ kind: 'plan', goal: '结算', tooLong: true, text: '', tasks: [{ from: 'codex', text: '改金额' }], standards: [{ text: long, source: 1 }] },
      { kind: 'status', text: '', standards: [...'甲乙丙丁戊'].map(text => ({ text })) }])
  expect(writer('Bash', { command: 'cd 项目 && ~/bin/codex-worker --read . 查' })).toBeUndefined()
  expect(writer('Bash', { command: 'codex-review .' })).toBeUndefined()
  expect(writer('Bash', { command: 'agy-worker . 改' })).toBe('antigravity')
})

it('每轮只让亲手写的话改删，归并后不丢标准和动手记录；坏文件不覆盖', async () => {
  const { home } = await setup(), path = join(home, '标准')
  const book = await AcceptanceBook.load(path)
  book.edit('a', edits(['能付款（立项书 1）', '能取消']), false, ['付款成功'])
  const first = book.get('a').items[0]!
  expect(first.from).toBe('付款成功')
  book.edit('a', edits(['加：能退款', '改 1：不付', '删 2']), false)
  expect(book.get('a').items.map(i => i.text)).toEqual(['能付款', '能取消', '能退款'])
  book.edit('a', edits(['改 1：能付款 → 能付款', '删 2：能取消', '改 3：能退款 → 收到退款']), true)
  expect(book.get('a').items).toEqual([first, expect.objectContaining({ text: '收到退款', state: 'open' })])
  book.edit('b', edits(['能看订单']), false)
  book.get('b').doer.push('codex')
  const parts = taskParts([{ id: 'a', from: 'me', kind: 'say', text: '做', at: 1 }, { id: 'p', from: 'claude', kind: 'plan', goal: '支付', text: '', at: 2 },
    { id: 's', from: 'claude', kind: 'summary', text: '好了', at: 3 }, { id: 'b', from: 'me', kind: 'say', text: '补一个', at: 4 },
    { id: 'q', from: 'claude', kind: 'plan', goal: '支付', text: '', at: 5 }])
  expect(book.merge(parts[0]!)).toBe(true)
  expect(book.view('b')).toBeUndefined()
  expect(book.view('a')?.doer).toEqual(['codex'])
  expect(book.view('a')?.items.at(-1)?.text).toBe('能看订单')
  await book.save()
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  await writeFile(path, '{"a":{}}')
  const bad = await AcceptanceBook.load(path)
  expect(bad.view('a')).toBeUndefined()
  bad.edit('a', edits(['覆盖']), true)
  await bad.save()
  expect(await readFile(path, 'utf8')).toBe('{"a":{}}')
})

it('先处理已收到的标准，子助手写和派写同一件事只拦一次，群里两件事不串', async () => {
  const at = await setup(), groups = at.open()
  await groups.say(key, events(hook('一'), hook('二', 'Bash', 'codex-worker . 改'), '【标准】\n- 显示单价', hook('三'), '【汇报】好了', end))
  const answers = async () => (await readFile(join(at.dir, '答复'), 'utf8')).trim().split('\n')
  await until(async () => expect(await answers()).toHaveLength(3))
  expect((await answers()).map(line => line.includes('请先发【标准】'))).toEqual([true, false, false])
  await groups.say(key, events('【分工】目标：支付\n- 标准：可以付款', hook('四'), '【总结】完成', end))
  await until(async () => expect(await answers()).toHaveLength(4))
  expect((await answers())[3]).not.toContain('deny')
  const tasks = (await groups.chat(key))!.tasks
  expect(tasks.map(t => t.acceptance?.items.map(i => i.text))).toEqual([['可以付款'], ['显示单价']])
  expect(tasks.map(t => t.acceptance?.doer)).toEqual([['claude'], ['codex', 'claude']])
})

it('立项项目的第一件事不带阶段标准；另有要求照常列，亲口改后保留立项书原文', async () => {
  const at = await setup(), groups = at.open()
  const options = (groups as any).options
  options.forGroup = () => ({ step: 0, proposal: { done: [{ text: '能下单' }], milestones: [{ title: '试用', pass: ['看到首页'] }] } })
  await groups.say(key, events('【汇报】好了', end), undefined, [], false, '', sayId(1))
  await until(async () => expect((await groups.chat(key))!.messages.at(-1)!.text).toBe('好了'))
  expect((await groups.chat(key))!.tasks[0]?.acceptance).toBeUndefined()
  await groups.say(key, events('【标准】\n- 能下单（立项书 1）', end), undefined, [], false, '', undefined, sayId(1))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.acceptance?.items).toMatchObject([{ text: '能下单', from: '能下单' }]))
  await groups.say(key, events('【标准】\n- 改 1：能下单 → 能撤单', end), undefined, [], false, undefined, undefined, sayId(1))
  await until(async () => expect((await groups.chat(key))!.messages.at(-1)).toMatchObject({ text: expect.stringContaining('立项书原文「能下单」') }))
})

it('文件证据只收项目内的普通文件和有效行号，拒绝密钥、父目录和链接', async () => {
  const { dir } = await setup()
  for (const name of ['页面', '.env', '密钥.pem', 'credentials.json']) await writeFile(join(dir, name), '一\n二\n三\n')
  await symlink(join(dir, '页面'), join(dir, '链接'))
  await symlink(dir, join(dir, '目录'))
  const proof = (path: string, end = 2) => fileProof(dir, { path, start: 2, end }, 'codex', '显示了第二行。')
  expect(await proof('页面')).toMatchObject({ raw: '二' })
  for (const path of ['../claude', join(dir, '页面'), '目录/页面', '链接', '.env', '密钥.pem', 'credentials.json']) expect(await proof(path)).toBeUndefined()
  for (const end of [1, 4, 42]) expect(await proof('页面', end)).toBeUndefined()
})

async function project() {
  const at = await setup()
  const { home, dir } = at
  execFileSync('git', ['init', '-q'], { cwd: dir, env: { HOME: home, PATH: process.env.PATH } })
  const host = (at.open() as any).options as GroupsOptions
  const path = join(home, '标准'), book = await AcceptanceBook.load(path)
  book.edit('a', edits(['显示金额']), false)
  const task = book.get('a')
  const start = await codeState(dir, home)
  task.before = start.stamp
  task.origin = start.origin
  await writeFile(join(dir, '页面'), '金额')
  const run = (round: string, data = book) => new TaskCheck().run(host, data, 'a', round, 1, dir)
  return { ...at, host, path, book, task, run }
}

it('动手的、关掉的、没有额度的跳过，虚假引用不给通过，格式错只重问一次', async () => {
  const { home, run, task, disabled, quotas } = await project()
  task.doer = ['claude']
  await mkdir(join(home, 'bin'))
  command(join(home, 'bin/codex-worker'), '#!/bin/sh\necho 额度用完 >> "$HOME/调用"\nexit 75\n')
  await writeFile(join(home, 'bin/agy-ask'), `#!/bin/sh
test -n "$AGY_SKIP_FAMILIES" || exit 1
echo 核对 >> "$HOME/调用"
echo "记录目录：$HOME"
echo '{"items":[{"id":"${task.items[0]!.id}","state":"met","text":"金额正确","proof":77}]}' > "$HOME/answer.md"
`, { mode: 0o700 })
  await run('一次')
  expect(task.items[0]?.state).toBe('unsure')
  expect(await readFile(join(home, '调用'), 'utf8')).toBe('额度用完\n核对\n')
  disabled.push('antigravity')
  quotas.mockResolvedValue([{ agent: 'codex', state: 'out', left: 0, window: 'week' }])
  task.stamp = '有改动'
  await run('二次')
  expect(await readFile(join(home, '调用'), 'utf8')).toBe('额度用完\n核对\n')
  disabled.pop()
  await writeFile(join(home, 'bin/agy-ask'), '#!/bin/sh\necho 重答 >> "$HOME/调用"\necho "记录目录：$HOME"\necho 错 > "$HOME/answer.md"\n')
  task.stamp = '又改动'
  await run('三次')
  expect((await readFile(join(home, '调用'), 'utf8')).match(/重答/gu)).toHaveLength(2)
  expect(task.items[0]?.state).toBe('unsure')
})

it('中断恢复，用户可以改判，结论不被重复核对覆盖，改文字和改代码后分别失效', async () => {
  const { dir, path, task, run, book } = await project()
  task.doer = ['claude', 'codex', 'antigravity']
  task.items[0]!.state = 'checking'
  await book.save()
  const again = await AcceptanceBook.load(path), now = again.get('a')
  expect(now.items[0]?.state).toBe('open')
  await run('恢复', again)
  expect(now.items[0]?.state).toBe('unsure')
  const id = now.items[0]!.id
  for (const verdict of ['met', 'unmet'] as const) expect(await again.judge('a', id, verdict, now.stamp!, 123)).toBe(true)
  await run('接着做', again)
  expect(now.items[0]).toMatchObject({ state: 'unmet', proof: [{ kind: 'seen', at: 123 }] })
  await writeFile(join(dir, '页面'), '又改了')
  await run('改代码', again)
  expect(now.items[0]).toMatchObject({ state: 'unsure', why: expect.stringContaining('你看过之后又改了') })
  await again.judge('a', id, 'met', now.stamp!, 456)
  again.edit('a', edits(['改 1：显示金额 → 显示价格']), true)
  await run('改文字', again)
  expect(now.items[0]).toMatchObject({ state: 'unsure', why: expect.stringContaining('你看过之后又改了') })
})

it('只认最后一轮本工作树真实跑过的检查，之后又改的不算，主群不重跑', async () => {
  const { dir, home, task, run, book } = await project()
  task.doer = ['claude', 'codex', 'antigravity']
  book.edit('a', edits(['改 1：显示金额 → 测试通过']), true)
  const id = 'codex-worker/1', record = join(home, 'agent-tools/runs', id)
  task.write = { id, dir, startedAt: 1 }
  await mkdir(record, { recursive: true })
  await writeFile(join(record, 'gate-card.json'), JSON.stringify({ worktree: dir, command: 'touch 不准运行' }))
  await writeFile(join(record, 'gate.log'), '检查原始内容')
  await writeFile(join(record, 'gate.json'), JSON.stringify({ passed: true, exit_code: 0 }))
  git({ dir, home }, 'add', '.')
  git({ dir, home }, 'commit', '-qm', '工人交回后提交')
  await run('第一次')
  expect(task.items[0]).toMatchObject({ state: 'met', proof: [{ kind: 'test', raw: expect.stringContaining('检查原始内容') }] })
  await writeFile(join(dir, '页面'), '改了')
  await run('第二次')
  expect(task.items[0]?.state).toBe('unsure')
  await expect(stat(join(dir, '不准运行'))).rejects.toThrow()
})

it('群里收尾后只问一回，关掉的助手不收资料；核对结果点回原任务，可改判并在重开后保留', async () => {
  const at = await project(), groups = at.open()
  await mkdir(join(at.home, 'bin'))
  command(join(at.home, 'bin/codex-worker'), '#!/bin/sh\necho 不能调用 > "$HOME/关掉的助手"\n')
  at.disabled.push('codex')
  command(join(at.home, 'bin/agy-ask'), `#!/usr/bin/env node
const fs = require('node:fs'), home = process.env.HOME
const ids = [...process.argv.at(-1).matchAll(/"id":"([a-f0-9-]+)"/g)].map(m => m[1])
fs.writeFileSync(home + '/分工', process.env.AGENT_ROLES_FILE)
fs.appendFileSync(home + '/核对', '问')
fs.writeFileSync(home + '/answer.md', JSON.stringify({ items: ids.map(id => ({ id, state: 'met', text: '金额已显示。', proof: { path: '页面', start: 1, end: 1 } })) }))
console.log('记录目录：' + home)
`)
  await groups.say(key, events('【标准】\n- 金额可见\n- 金额正确', hook('写'), '【汇报】好了', end))
  const current = async () => (await groups.chat(key))!.tasks[0]!
  await until(async () => expect((await current()).acceptance?.checkedAt).toBeDefined())
  expect(await readFile(join(at.home, '分工'), 'utf8')).toBe((await at.calls())[0]!.rolesFile)
  const task = await current(), id = task.acceptance!.items[0]!.id
  expect(task.acceptance?.items[0]).toMatchObject({ state: 'met', proof: [{ by: 'antigravity', raw: '金额' }] })
  // 结论先存好，群里那句话随后才发。
  await until(async () => expect((await groups.chat(key))!.messages.at(-1)).toMatchObject({ accept: task.id, text: '逐条核对完了：2 条都做到了' }))
  expect(await groups.judge(key, task.id, id, 'unmet')).toBe(true)
  git(at, 'add', '.')
  git(at, 'commit', '-qm', '第一条判断后提交')
  expect(await groups.judge(key, task.id, task.acceptance!.items[1]!.id, 'met')).toBe(true)
  await groups.shutdown()
  let now = Date.now()
  const again = at.open(() => now)
  await again.resume()
  await until(() => expect(again.count).toBe(0))
  expect((await again.chat(key))!.tasks[0]!.acceptance?.items).toMatchObject([
    { state: 'unmet', proof: [{ kind: 'seen' }] }, { state: 'met', proof: [{ kind: 'seen' }] },
  ])
  await expect(stat(join(at.home, '关掉的助手'))).rejects.toThrow()
  expect(await readFile(join(at.home, '核对'), 'utf8')).toBe('问')
  await writeFile(join(at.dir, '页面'), '更新后的金额')
  now += 31_000
  await until(async () => expect((await again.chat(key))!.tasks[0]!.acceptance?.items[0]).toMatchObject({
    state: 'met', proof: [{ text: expect.stringContaining('你看过之后又改了'), raw: '更新后的金额' }],
  }))
  expect(await readFile(join(at.home, '核对'), 'utf8')).toBe('问问')
})

it('核对期间改动一次作废重来，再改就等下一次收尾', async () => {
  const { home, run, task } = await project()
  await mkdir(join(home, 'bin'))
  await writeFile(join(home, 'bin/codex-worker'), `#!/bin/sh
echo 改 >> 页面
echo 问 >> "$HOME/次数"
echo "记录目录：$HOME"
echo '{"items":[{"id":"${task.items[0]!.id}","state":"unsure","text":"缺少依据。"}]}' > "$HOME/report.md"
`, { mode: 0o700 })
  expect(await run('收尾')).toContain('下次收尾')
  expect(task.items[0]?.state).toBe('open')
  expect(await readFile(join(home, '次数'), 'utf8')).toBe('问\n问\n')
})

it('后台通知不沿用刚才那句话的改删权限', async () => {
  const at = await setup(), groups = at.open()
  const notice = { type: 'control_request', request_id: '通知',
    request: { subtype: 'hook_callback', input: { hook_event_name: 'UserPromptSubmit', prompt: '<task-notification>交回' } } }
  await groups.say(key, events('【标准】\n- 原文\n- 保留', '【标准】\n- 改 1：原文 → 亲口改', notice,
    '【标准】\n- 改 1：自己改\n- 删 2\n- 加：补充', hook('写'), '【汇报】好了', end))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.acceptance?.items.map(i => i.text)).toEqual(['亲口改', '保留', '补充']))
})

it('只读 Claude 计入输入、输出和缓存，启动前关掉就不送资料', async () => {
  const at = await project(), { task, home, run, available, disabled } = at
  task.doer = ['codex', 'antigravity']
  const found = await available()
  found.binary.path = join(home, '核对')
  await writeFile(found.binary.path, `#!/bin/sh
case "$*" in *"Read,Grep,Glob"*) ;; *) exit 1;; esac
cat >> "$HOME/收到"
echo '${JSON.stringify({ result: JSON.stringify({ items: [{ id: task.items[0]!.id, state: 'unsure', text: '看不出来。' }] }),
    usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } })}'
`, { mode: 0o700 })
  available.mockResolvedValueOnce(found)
  await run('核对')
  expect(task.costs).toMatchObject([{ agent: 'claude', tokens: 10 }])
  const sent = await readFile(join(home, '收到'), 'utf8')
  expect(sent).toContain('显示金额')
  available.mockImplementationOnce(async () => { disabled.push('claude'); return found })
  task.stamp = '变过'
  await run('重查')
  expect(await readFile(join(home, '收到'), 'utf8')).toEqual(sent)
})

it('点停下会中止核对，不把中止当成没法核对', async () => {
  const at = await project(), groups = at.open()
  await mkdir(join(at.home, 'bin'))
  command(join(at.home, 'bin/codex-worker'), '#!/bin/sh\necho 核对 > "$HOME/正在核对"\nsleep 30\n')
  await groups.say(key, events('【标准】\n- 显示金额', hook('写'), '【汇报】好了', end))
  // 假的 Claude 和假的 Codex 第一次运行都要等系统扫描，分两步等，不合用一个时限。
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.acceptance?.items[0]?.state).toBe('checking'))
  await until(async () => expect(await readFile(join(at.home, '正在核对'), 'utf8')).toContain('核对'))
  expect((await groups.chat(key))!.tasks[0]?.acceptance?.items[0]?.state).toBe('checking')
  await groups.halt(key)
  const chat = (await groups.chat(key))!
  expect(chat.tasks[0]?.acceptance?.items[0]?.state).toBe('open')
  expect(chat.messages.some(m => m.text.startsWith('逐条核对完了'))).toBe(false)
})

it('只读核对的用量归到这件事，下一件不重复记', async () => {
  const at = await project(), groups = at.open(), usage = new GroupLogUsage()
  const options = (groups as any).options as GroupsOptions
  options.usage = async request => usage.read(request)
  const checker = await at.available()
  checker.binary.path = join(at.home, '核对用量')
  command(checker.binary.path, `#!/usr/bin/env node
let data = ''
process.stdin.on('data', chunk => data += chunk)
process.stdin.on('end', () => {
  const id = /"id":"([a-f0-9-]+)"/.exec(data)[1]
  const result = JSON.stringify({ items: [{ id, state: 'unsure', text: '缺少依据。' }] })
  console.log(JSON.stringify({ result, usage: { input_tokens: 5, output_tokens: 2 } }))
})
`)
  at.available.mockResolvedValueOnce(await at.available()).mockResolvedValueOnce(checker)
  await groups.say(key, events('【标准】\n- 显示金额', hook('派写', 'Bash', 'codex-worker . 改'), '【汇报】好了', end))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.tokens).toEqual({ claude: 7 }))
  await groups.say(key, events('【汇报】回答另一个问题', end))
  await until(async () => expect((await groups.chat(key))!.tasks.map(t => t.tokens)).toEqual([undefined, { claude: 7 }]))
  expect((await groups.chat(key))!.today).toEqual({ claude: 7 })
})

it('核对完重新统计时，先留着原来的用量，不短暂变空', async () => {
  const at = await project(), groups = at.open()
  const options = (groups as any).options as GroupsOptions, reading = vi.fn()
  let hold = false
  options.usage = async request => {
    if (hold) { reading(); await new Promise(() => {}) }
    const tasks = new Map(request.parts.map(part => [part.id, { claude: 5 }]))
    return { sources: new Map(), tasks, today: { claude: 5 }, last: new Map(), lastAt: Date.now() }
  }
  vi.spyOn(TaskCheck.prototype, 'run').mockResolvedValue('逐条核对完了')
  await groups.say(key, events('【标准】\n- 显示金额', hook('派写', 'Bash', 'codex-worker . 改'), end))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.tokens).toEqual({ claude: 5 }))
  hold = true
  await groups.say(key, events('【汇报】好了', end))
  await until(async () => expect((await groups.chat(key))!.messages.some(m => m.text === '逐条核对完了')).toBe(true))
  await until(async () => { await groups.chat(key); expect(reading).toHaveBeenCalled() })
  expect((await groups.chat(key))!.tasks.at(-1)?.tokens).toEqual({ claude: 5 })
})

it('同样内容改时间、暂存和提交不影响核对，真正修改或删除才变', async () => {
  const at = await project(), page = join(at.dir, '页面')
  const stamp = async () => (await codeState(at.dir, at.home)).stamp
  const original = await stamp()
  await writeFile(page, '金额')
  expect(await stamp()).toBe(original)
  git(at, 'add', '.')
  expect(await stamp()).toBe(original)
  git(at, 'commit', '-qm', '初稿')
  expect(await stamp()).toBe(original)
  await writeFile(page, '金额！')
  expect(await stamp()).not.toBe(original)
  git(at, 'rm', '-qf', '页面')
  expect(await stamp()).not.toBe(original)
})

it('每次可列五条，追加和归并超过五条重开仍在，拒绝改删会说清原因', async () => {
  const { path, book } = await project()
  book.edit('a', edits([...'甲乙丙丁戊']), true)
  book.edit('b', edits(['己']), true)
  book.merge({ id: 'a', messages: [{ id: 'b' }] } as any)
  expect.soft(book.edit('a', edits(['改 1：改名', '删 2']), false)).toMatch(/亲口|亲自/u)
  expect.soft(book.edit('a', edits(['删 99']), true)).toMatch(/编号|第 99/u)
  book.edit('c', edits(['唯一']), true)
  expect.soft(book.edit('c', edits(['删 1：' + book.get('c').items[0]!.text]), true)).toContain('一条')
  await book.save()
  expect((await AcceptanceBook.load(path)).get('a').items.map(i => i.text)).toEqual(['显示金额', ...'甲乙丙丁戊己'])
})

it('带引号、前缀和多段命令都认派写，拿不准只记动手，真改项目才先拦', async () => {
  for (const command of ['nohup "/有 空格/codex-worker" . 改 &', '(env X=1 timeout 30 codex-worker . 改)',
    'codex-worker --read . 看 && codex-worker . 改', "timeout 5s '~/bin/codex-worker' . 改"])
    expect.soft(writer('Bash', { command })).toBe('codex')
  expect.soft(writer('Bash', { command: 'git status && cat 说明' })).toBeUndefined()
  expect.soft(writer('Bash', { command: 'env X=1 codex-worker --read . 看 2>&1' })).toBeUndefined()
  expect.soft(writer('Bash', { command: 'time env -i X=1 codex-worker . 改' })).toBe('codex')
  // 只查装在哪儿，不是派活。
  expect.soft(writers('Bash', { command: 'command -v codex-worker' })).not.toContain('codex')
  expect.soft(writer('Bash', { command: 'nohup "/有 空格/agy-worker" . 改 >/dev/null 2>&1 &' })).toBe('antigravity')
  expect.soft(writer('Bash', { command: 'git diff --output=改动' })).toBe('claude')
  const at = await setup(), groups = at.open()
  await groups.say(key, events(hook('未知', 'Bash', 'python 改.py'), hook('拦', 'Bash', 'sed -i s/a/b/ 页面'), '【标准】\n- 金额正确',
    hook('写', 'Bash', 'echo 1 > 页面; env X=1 agy-worker . 改'), '【汇报】好了', end))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.state).toBe('done'))
  const answers = async () => (await readFile(join(at.dir, '答复'), 'utf8')).trim().split('\n')
  await until(async () => expect(await answers()).toHaveLength(3))
  expect((await answers()).map(line => line.includes('请先发【标准】'))).toEqual([false, true, false])
  expect((await groups.chat(key))!.tasks[0]?.acceptance?.doer).toEqual(['claude', 'antigravity'])
})

type Project = Awaited<ReturnType<typeof project>>
async function gateRecord(at: Project, output: string, exit = 0) {
  const id = 'codex-worker/2', record = join(at.home, 'agent-tools/runs', id)
  at.task.write = { id, dir: at.dir, startedAt: 1 }
  await mkdir(record, { recursive: true })
  await writeFile(join(record, 'gate-card.json'), JSON.stringify({ worktree: at.dir, command: '检查项目' }))
  await writeFile(join(record, 'gate.log'), output)
  await writeFile(join(record, 'gate.json'), JSON.stringify({ passed: exit === 0, exit_code: exit }))
}

function answer(at: Project, ...texts: string[]) {
  return JSON.stringify({ items: at.task.items.map(({ id }, i) => ({ id, state: 'met', text: texts[i] ?? '金额正确。', proof: 1 })) })
}

it('回答有围栏也只问一次，文件名只影响那条，金额、小数和版本可以用', async () => {
  const at = await project()
  at.book.edit('a', edits(['版本', '金额']), true)
  await gateRecord(at, '通过')
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue('前言\n```json\n' +
    answer(at, '在 cart.ts 实现。', '版本为 v1.2.3。', '显示 3.50 元，折扣为 0.8。') + '\n```')
  await at.run('核对')
  expect.soft(ask).toHaveBeenCalledOnce()
  expect(at.task.items.map(i => i.state)).toEqual(['unsure', 'met', 'met'])
})

it('引用没有通过的检查，不能说做到了', async () => {
  const at = await project()
  await gateRecord(at, '失败', 1)
  vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  await at.run('核对')
  expect(at.task.items[0]?.state).toBe('unsure')
})

it('敏感文件、片段和检查输出都不用，不存、不显示、不交给另一家', async () => {
  const at = await project()
  for (const path of ['prod.env', 'test.env', 'tokens.json', 'service-account-a.json', '.dev.vars', '.envrc', '.pypirc', '记录']) {
    await writeFile(join(at.dir, path), path === '记录' ? '密码：示例' : '文字')
    expect.soft(await fileProof(at.dir, { path, start: 1, end: 1 }, 'codex', '已看到')).toBeUndefined()
  }
  at.host.sensitiveWords = () => ['内部代号']
  await gateRecord(at, '内部代号')
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  await at.run('核对')
  expect.soft(ask.mock.calls[0]![3]).not.toMatch(/内部代号|prod.env|tokens.json/u)
  expect.soft(await readFile(at.path, 'utf8')).not.toContain('内部代号')
  expect(at.book.view('a')!.items[0]?.state).toBe('unsure')
})

// 整份复制用的是 macOS 的写时复制参数，监控台也只在 Mac 上跑。
it.runIf(process.platform === 'darwin')('副本重跑只清理检查自己的产物，不覆盖原有文件、不反复重新核对', async () => {
  const at = await project()
  await gateRecord(at, '旧的检查')
  at.task.gate = { id: at.task.write!.id, stamp: '旧的内容' }
  const check = vi.spyOn(automations, 'runCheck').mockImplementation(async (_, dir) => {
    await writeFile(join(dir, '产物'), '新的')
    await writeFile(join(dir, '页面'), '改写')
    return { state: 'passed', text: '成功' }
  })
  vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  await new TaskCheck().run(at.host, at.book, 'a', '核对', 1, at.dir, at.dir)
  expect.soft(await readFile(join(at.dir, '页面'), 'utf8')).toBe('金额')
  await expect(stat(join(at.dir, '产物'))).rejects.toThrow()
  expect(check).toHaveBeenCalledOnce()
  expect(at.task.items[0]?.state).toBe('met')
})

it('核对只按 Gemini 组判断 Antigravity 额度', async () => {
  const at = await project()
  at.task.doer = ['codex', 'claude']
  at.host.quotas = async group => group === 'Gemini' ? [] : [{ agent: 'antigravity', state: 'out', left: 0, window: 'week' }]
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  await at.run('核对')
  expect(ask.mock.calls.map(call => call[2])).toEqual(['antigravity'])
})

it('进度和只看不中止核对，发新活不等旧进程退完，退出受现有时限约束', async () => {
  const at = await setup(), groups = at.open(Date.now, undefined, 80)
  // 先等假的 Claude 跑起来，第一次运行的系统扫描不算进下面的时限。
  await groups.say(key, events('【汇报】在', end))
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('在'))
  const wait = Promise.withResolvers<void>(), stop = vi.fn(async () => {})
  ;(groups as any).checks.set(key, { check: { stop }, done: wait.promise })
  const timeout = new Promise(resolve => setTimeout(() => resolve('超时'), 1800))
  try {
    const look = groups.say(key, events('【汇报】看完', end), undefined, [], true)
    const query = groups.say(key, '进度怎么样？')
    expect.soft(stop).not.toHaveBeenCalled()
    const write = groups.say(key, events('【汇报】好了', end))
    expect.soft(await Promise.race([Promise.all([look, query, write]), timeout])).not.toBe('超时')
    expect.soft(stop).toHaveBeenCalledOnce()
    const shutdown = groups.shutdown()
    expect.soft(await Promise.race([shutdown, new Promise(resolve => setTimeout(() => resolve('超时'), 600))])).toBeUndefined()
  } finally { wait.resolve() }
})

it('新的一件收尾后补核对中断的上一件；旧事能按当前内容下结论', async () => {
  let now = Date.now()
  const at = await project(), groups = at.open(() => now)
  const wait = Promise.withResolvers<string>()
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValueOnce(wait.promise)
    .mockImplementation(async (_, __, ___, prompt) => JSON.stringify({ items: [
      { id: /"id":"([a-f0-9-]+)"/u.exec(prompt)![1], state: 'unsure', text: '没有依据。' },
    ] }))
  await groups.say(key, events('【标准】\n- 显示金额', hook('写'), '【汇报】好了', end))
  await until(async () => { await groups.chat(key); expect(ask).toHaveBeenCalledOnce() })
  // 新的一件收下以后才停正在做的核对，停了那边才有回音。
  vi.spyOn(ReadOnlyProcess.prototype, 'stop').mockImplementation(async () => wait.resolve('中止'))
  await groups.say(key, events('【汇报】另一件完成', end))
  await until(async () => expect((await groups.chat(key))!.tasks[1]?.acceptance?.checkedAt).toBeDefined())
  const old = (await groups.chat(key))!.tasks[1]!
  expect(ask).toHaveBeenCalledTimes(2)
  await writeFile(join(at.dir, '页面'), '新内容')
  const id = old.acceptance!.items[0]!.id
  for (const verdict of ['met', 'unmet'] as const) {
    expect(await groups.judge(key, old.id, id, verdict)).toBe(true)
    expect((await groups.chat(key))!.tasks[1]!.acceptance!.items[0]).toMatchObject({ state: verdict, proof: [{ kind: 'seen' }] })
  }
  expect(ask).toHaveBeenCalledTimes(2)
  // 后来的改动属于后来的事，做完的旧事保留当时的结论，也不再花额度重核。
  await writeFile(join(at.dir, '页面'), '又改了')
  now += 31_000
  for (let i = 0; i < 3; i++) {
    await groups.chat(key)
    await new Promise(done => setTimeout(done, 50))
  }
  expect((await groups.chat(key))!.tasks[1]!.acceptance!.items[0]).toMatchObject({ state: 'unmet', proof: [{ kind: 'seen' }] })
  expect(ask).toHaveBeenCalledTimes(2)
})

// 整份复制用的是 macOS 的写时复制参数，监控台也只在 Mac 上跑。
it.runIf(process.platform === 'darwin')('重跑时原副本也有新文件，保留并在群里说明，不拿过期的结果去问助手', async () => {
  const at = await project()
  await gateRecord(at, '旧检查')
  at.task.gate = { id: at.task.write!.id, stamp: '旧内容' }
  const check = vi.spyOn(automations, 'runCheck').mockImplementation(async (_, dir) => {
    await writeFile(join(dir, '临时'), '检查输出')
    await writeFile(join(at.dir, '用户新建'), '保留')
    return { state: 'passed', text: '成功' }
  })
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  const status = await new TaskCheck().run(at.host, at.book, 'a', '核对', 1, at.dir, at.dir)
  expect(await readFile(join(at.dir, '用户新建'), 'utf8')).toBe('保留')
  expect.soft(status).toContain('保留')
  expect(check).toHaveBeenCalledTimes(2)
  expect(ask).toHaveBeenCalledOnce()
})

it('没人能核对和回答对不上的，下次收尾重新核对；看不出和三家都动过手的不重来', async () => {
  const at = await project(), ask = vi.spyOn(ReadOnlyProcess.prototype, 'run')
  const out = (...agents: string[]) => at.quotas.mockResolvedValue(agents.map(agent => ({ agent, state: 'out', left: 0, window: 'week' })) as never)
  at.task.doer = ['claude']
  out('codex', 'antigravity')
  await at.run('一')
  expect(at.task.items[0]).toMatchObject({ state: 'unsure', why: '没动过手的助手目前都不可用或额度已用完。' })
  expect(ask).not.toHaveBeenCalled()
  out()
  ask.mockResolvedValue('错')
  // 旧记录没有这个标记，按那两句固定的理由认出来。
  for (const why of ['你看过之后又改了。核对的回答没能和标准一一对应。', '没动过手的助手目前都不可用或额度已用完。']) {
    at.task.items = [{ id: at.task.items[0]!.id, text: '显示金额', state: 'unsure', why }]
    await at.book.save()
    ask.mockClear()
    await at.run('旧记录', await AcceptanceBook.load(at.path))
    expect(ask).toHaveBeenCalledTimes(2)
  }
  const again = await AcceptanceBook.load(at.path), item = () => again.get('a').items[0]!
  expect(item()).toMatchObject({ state: 'unsure', why: '核对的回答没能和标准一一对应。' })
  // 核对的进程没起来也一样。
  ask.mockClear().mockRejectedValue(new Error('没起来'))
  await at.run('三', again)
  expect(ask).toHaveBeenCalledTimes(2)
  expect(item().state).toBe('unsure')
  ask.mockClear().mockResolvedValue(answer(at).replace('"met"', '"unsure"'))
  await at.run('四', again)
  expect(ask).toHaveBeenCalledOnce()
  expect(item()).toMatchObject({ state: 'unsure' })
  await at.run('五', again)
  expect(ask).toHaveBeenCalledOnce()
  again.get('a').doer = ['claude', 'codex', 'antigravity']
  again.get('a').stamp = '又改动'
  await at.run('六', again)
  expect(item()).toMatchObject({ why: '三家都动过手，没有其他助手能独立核对。' })
  expect(item()).not.toHaveProperty('retry')
})

it('给旧事的一条下结论，不把其余条目当成按现在的内容核对过', async () => {
  let shift = 0
  const at = await project(), groups = at.open(() => Date.now() + shift)
  const state: Record<string, string> = { 好看: 'unsure' }
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockImplementation(async (_, __, ___, prompt) => JSON.stringify({
    items: [...prompt.matchAll(/"id":"([a-f0-9-]{36})","text":"([^"]*)"/gu)].map(([, id, text]) => ({ id, state: state[text!] ?? 'met', text: '页面上是这样。', proof: { path: '页面', start: 1, end: 1 } })) }))
  const old = async () => (await groups.chat(key))!.tasks.find(task => task.id === sayId(1))!.acceptance!
  const states = async () => (await old()).items.map(item => item.state)
  await groups.say(key, events('【标准】\n- 有金额\n- 好看', hook('写'), '【汇报】好了', end), undefined, [], false, undefined, sayId(1))
  await until(async () => expect(await states()).toEqual(['met', 'unsure']))
  await groups.say(key, events('【汇报】另一件完成', end), undefined, [], false, undefined, sayId(2), 'new')
  await until(async () => expect((await groups.chat(key))!.tasks.find(task => task.id === sayId(2))?.state).toBe('done'))
  await writeFile(join(at.dir, '页面'), '没有了')
  state.有金额 = 'unmet'
  const calls = ask.mock.calls.length
  expect(await groups.judge(key, sayId(1), (await old()).items[1]!.id, 'met')).toBe(true)
  const said = (await groups.chat(key))!.messages.at(-1)!.text
  expect.soft(said).toBe('「好看」你看过后确认做到了。其余标准还是之前核对的结果。')
  shift += 31_000
  await groups.say(key, events('【总结】看过了', end), undefined, [], false, undefined, sayId(3), sayId(1))
  await until(async () => expect(await states()).toEqual(['unmet', 'met']))
  expect(ask).toHaveBeenCalledTimes(calls + 1)
  expect((await old()).items[1]).toMatchObject({ proof: [{ kind: 'seen' }] })
  // 按同一份内容下的结论不会反复引出核对。
  for (let i = 0; i < 3; i++) { shift += 31_000; await groups.chat(key); await new Promise(done => setTimeout(done, 50)) }
  expect(ask).toHaveBeenCalledTimes(calls + 1)
})

it('查看、测试、提交和派活正文不记 Claude，写进项目才提醒', async () => {
  const body = '"$(cat <<\'EOF\'\n请核对 "金额" > 0\nEOF\n)"'
  for (const command of ['find . -name "*.ts"', "sed -n '1,5p' 文件", "awk '{print $1}' 文件", 'sort 文件', 'jq . 文件',
    'echo ok', 'ps aux', 'pnpm test', 'node_modules/.bin/tsc -p tsconfig.json', 'node --test a', 'git add . && git commit -m 一次 && git push',
    'agent-quota', 'echo ok > /tmp/out', 'codex-worker --read . ' + body + ' > /tmp/结果 2>&1']) {
    expect.soft(writers('Bash', { command }), command).toEqual([])
  }
  for (const tool of ['Bash', 'Monitor']) expect.soft(writers(tool, { command: 'codex-worker . ' + body + ' >>/tmp/out 2>&1' }), tool).toEqual(['codex'])
  for (const command of ['find . -delete', 'find . -exec 改 {} \\;', "awk '{print > \"结果\"}' 文件"]) {
    expect.soft(writer('Bash', { command })).toBe('claude')
  }
  const at = await setup(), groups = at.open()
  await groups.say(key, events(hook('外', 'Bash', 'echo ok > /tmp/out'), hook('内', 'Bash', 'echo ok >> "' + at.dir + '/结果"'), '【汇报】完成', end))
  const answers = async () => (await readFile(join(at.dir, '答复'), 'utf8')).trim().split('\n')
  await until(async () => expect(await answers()).toHaveLength(2))
  expect((await answers()).map(line => line.includes('请先发【标准】'))).toEqual([false, true])
})

it('只问不改的问答收尾后不留待核对标准', async () => {
  const at = await setup(), groups = at.open()
  await groups.say(key, events('【标准】\n- 解释金额', hook('查', 'Bash', 'find . -name 页面'), '【汇报】回答了', end))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.state).toBe('done'))
  expect((await groups.chat(key))!.tasks[0]?.acceptance).toBeUndefined()
})

it('改删标准要带编号和原文，对不上就不动，原文里有箭头也认得', async () => {
  const book = await AcceptanceBook.load(join((await setup()).home, '标准'))
  book.edit('a', edits(['有金额', '从草稿 → 发布', '能退款']), false)
  const texts = () => book.get('a').items.map(item => item.text)
  for (const line of ['删 1', '改 1：新的', '改 1', '删 1：能退款', '改 1：能退款 → 能换货', '改 1：有金额 → ', '改 1：有金额和税 → 新的', '删 1：有金额和税']) {
    expect.soft(book.edit('a', edits([line]), true), line).toBe('第 1 条是「有金额」，写的原文对不上，原标准没动。')
  }
  expect(book.edit('a', edits(['改 1：有金额 → ' + '长'.repeat(61)]), true)).toContain('超过 60 字')
  expect(texts()).toEqual(['有金额', '从草稿 → 发布', '能退款'])
  expect(book.edit('a', edits(['改 2：从草稿 → 发布 → 能发布', '删 3：能退款']), true)).toBe('做到什么算完：「从草稿 → 发布」改成「能发布」，删去「能退款」。')
  expect(texts()).toEqual(['有金额', '能发布'])
})

it('以前存下的多行、带加粗、结尾是空格的标准，照原文也能改和删；对不上仍不动', async () => {
  const path = join((await setup()).home, '标准')
  const texts = ['改登录页\n按钮放大\n字体换掉', '把 **标题** 改粗', '结尾是空格 ', '能退款']
  await writeFile(path, JSON.stringify({ a: { items: texts.map((text, i) => ({ id: '第' + i, text, state: 'open' })), doer: [], original: {}, seen: {}, costs: [] } }))
  for (const [copied, left] of [
    [['删 1：改登录页 按钮放大 字体换掉', '删 2：把 标题 改粗', '删 3：结尾是空格'], ['能退款']],
    [['改 1：改登录页  按钮放大 字体换掉 → 能登录', '改 2：把 **标题** 改粗 → 标题醒目', '改 3：结尾是空格 → 没有空格'], ['能登录', '标题醒目', '没有空格', '能退款']],
    [['删 1：改登录页', '删 2：把标题改粗', '改 3：结尾 → 没有空格'], ['改登录页 按钮放大 字体换掉', '把 标题 改粗', '结尾是空格', '能退款']],
  ] as const) {
    const book = await AcceptanceBook.load(path)
    book.edit('a', edits([...copied]), true)
    expect(book.get('a').items.map(item => item.text)).toEqual(left)
  }
})

it('接着做一件已有标准的事，把带编号的现有标准一起交给 Claude；新的一件和只看不带', async () => {
  const at = await project(), groups = at.open()
  await groups.say(key, events('【标准】\n- 有金额\n- 能退款', hook('写'), end), undefined, [], false, undefined, sayId(1))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.acceptance?.items).toHaveLength(2))
  await groups.say(key, events('【汇报】另说一件', end), undefined, [], false, undefined, sayId(2), 'new')
  await groups.say(key, events('【汇报】看看', end), undefined, [], true, undefined, sayId(3), sayId(1))
  await groups.say(key, events('【汇报】第二条不要了', '【标准】\n- 删 2：能退款', end), undefined, [], false, undefined, sayId(4), sayId(1))
  await until(async () => expect((await groups.chat(key))!.tasks.find(task => task.id === sayId(1))!.acceptance!.items.map(item => item.text)).toEqual(['有金额']))
  const texts = await at.texts()
  expect(texts.filter(text => text.includes('1. 有金额')).map(text => /另说一件|看看|第二条不要了/u.exec(text)?.[0])).toEqual(['第二条不要了'])
  expect(texts.find(text => text.includes('第二条不要了'))).toContain('现有标准，要改要删时照抄编号和原文：\n1. 有金额\n2. 能退款\n')
  for (const text of texts) expect(humanText(text, 'claude')).toMatch(/^事件：/u)
})

const rewriting = ['npx eslint . --fix', 'eslint --fix-type problem --fix src', 'npm run lint -- --fix', 'npm run lint:fix', 'npm run test:fix', 'yarn test:format',
  'npm test -- -u', 'npx vitest run -u', 'pnpm test --update', 'jest --updateSnapshot', 'pnpm test:update-snapshots', 'node --test --test-update-snapshots',
  'pytest --snapshot-update', 'pytest --inline-snapshot=fix', 'pytest --inline-snapshot=create', 'pytest --inline-snapshot=trim', 'pytest --inline-snapshot=report,update', 'pytest --inline-snapshot fix', 'pytest --force-regen', 'npx vitest -u=true', 'npx vitest run -u=all', 'go test ./... -update', 'go test ./... -update-golden',
  'npm run test:u', 'npm run test:snap', 'pnpm test:snapshots:update', 'npm run test:snapshot:u', 'npm run test:snapshots-write', 'npm run test:snapshotUpdate', 'npm run test:snapshot -- -u', 'npm run lint:write', 'npm run lint -- --write', 'npm run lint -- --apply',
  'UPDATE_SNAPSHOTS=1 npm test', 'env UPDATE_SNAPSHOT=true npm test', 'CI=1 UPDATE_GOLDEN=1 go test ./...', 'UPDATE_EXPECT=1 cargo test', 'INSTA_UPDATE=always cargo test', 'SNAPSHOT_UPDATE=1 pytest',
  'UPDATE_SNAPS=true go test ./...', 'TRYBUILD=overwrite cargo test', 'SNAPSHOT=update npm test', 'cargo test -- --bless', 'BLESS=1 cargo test',
  'npm run lint:autofix', 'npm run test:overwrite', 'npm run test:accept', 'npm run test:record', 'pnpm test:bless', 'npm run test:approve', 'npm run test:regen', 'pnpm test:regenerate', 'APPROVE=1 npm test', 'REGENERATE=1 npm test',
  'time UPDATE_SNAPSHOTS=1 npm test', 'env -i UPDATE_SNAPSHOTS=1 npm test', 'env -u CI UPDATE_SNAPSHOTS=1 npm test', 'time -p npm run lint:fix', '! UPDATE_SNAPSHOTS=1 npm test',
  '{ UPDATE_SNAPSHOTS=1 npm test; }', 'command -p env UPDATE_SNAPSHOTS=1 npm test', 'timeout -k 5 60 env UPDATE_SNAPSHOTS=1 npm test', 'nohup npx eslint . --fix',
  'caffeinate -i npm test -- -u', 'nice -n 5 npm run lint:fix', 'exec npx eslint . --fix', 'sudo -u 谁 UPDATE_SNAPSHOTS=1 npm test']
it('带自动修复或更新快照的检查算动过手，也不当成只跑检查的依据', () => {
  for (const command of rewriting) {
    expect.soft(writers('Bash', { command }), command).toEqual(['claude'])
    expect.soft(outcome(command, '# pass 5\n# fail 0'), command).toBeUndefined()
  }
  for (const command of ['npx eslint . --fix-dry-run', 'npx eslint .', 'npm test -- --grep=update', 'npm run test:prefix', 'npx vitest run --update=false',
    'npx vitest run -u=false', 'npm run test:unit', 'go test ./... -update=false', 'UPDATE_SNAPSHOTS=0 npm test', 'INSTA_UPDATE=no cargo test', 'NO_UPDATE_NOTIFIER=1 npm test', 'pytest --inline-snapshot=report',
    'time npm test', 'env -i CI=1 npm test', 'env -u CI npm test', 'timeout 60 npm test', 'SNAPSHOT=check npm test', 'TRYBUILD=wip cargo test', 'npm run test:recorder', 'npm run test:acceptance', 'npm run test -- --bless=false',
    'npm run test:snapshot', 'pnpm test:snapshots', 'pytest --inline-snapshot=short-report', 'pytest --inline-snapshot=disable', 'pytest --inline-snapshot report', 'npm run test:golden', 'npm run test:approved', 'npm run test:regenerated', 'APPROVE=0 npm test', 'REGENERATE=false npm test',
    'caffeinate -t 60 npm test', 'nice -n 5 npm test', 'nice -5 npm test', 'exec npm test', 'sudo -nu 谁 npm test',
    'sort -u 文件', 'rg -- --fix package.json', 'git push -u origin 分支', 'echo npm test -u']) {
    expect.soft(writers('Bash', { command }), command).toEqual([])
  }
  for (const command of ['npx eslint . --fix-dry-run', 'npx vitest run --update=false', 'UPDATE_SNAPSHOTS=0 npm test', 'NO_UPDATE_NOTIFIER=1 npm test', 'npm run test:snapshot', 'pnpm test:snapshots', 'APPROVE=0 npm test']) expect(outcome(command), command).toBe(true)
})

it('套着别的命令派活，仍记成派给的那一家动手', () => {
  for (const wrap of ['caffeinate', 'caffeinate -dis', 'caffeinate -i -t 3600', 'caffeinate -it 3600', 'caffeinate -w 123', 'nice', 'nice -n 5', 'nice -5', 'nice --adjustment 5', '/usr/bin/nice -n -5',
    'exec', 'exec -a 名字', 'exec -cl', 'sudo', 'sudo -u 谁', 'sudo -nu 谁', 'sudo --user 谁 -g 组', 'sudo -E -- ', 'sudo -u 谁 A=1', 'nohup caffeinate -i nice -n 5', 'A=1 exec env B=2']) {
    expect.soft(writers('Bash', { command: wrap + ' codex-worker . 改' }), wrap).toEqual(['codex'])
    expect.soft(writers('Bash', { command: wrap + ' agy-worker . 改' }), wrap).toEqual(['antigravity'])
    expect.soft(writers('Bash', { command: wrap + ' codex-worker --read . 看' }), wrap).toEqual([])
  }
  for (const command of ['sudo rm 文件', 'exec 改', 'caffeinate -t 60 改', 'nice -n 5 改', 'nice', 'sudo -v']) expect.soft(writers('Bash', { command }), command).toEqual(['claude'])
  // 套了命令的检查，通过了不作证，写明没通过的才算；换了目录的都不算。
  for (const wrap of ['caffeinate -t 60', 'nice -n 5', 'exec', 'sudo -u 谁']) {
    expect.soft(outcome(wrap + ' npm test', '# pass 5\n# fail 0'), wrap).toBeUndefined()
    expect.soft(outcome(wrap + ' npm test', '# pass 5\n# fail 2'), wrap).toBe(false)
  }
  for (const wrap of ['sudo -D /别处', 'sudo -nD /别处', 'sudo --chdir=/别处', 'sudo -R /别处']) expect.soft(outcome(wrap + ' npm test', '# pass 5\n# fail 2'), wrap).toBeUndefined()
})

it.each([['认得的写法', 'npx eslint . --fix', ['claude']], ['没认出来的写法', 'npm test', []]])('只靠命令改了文件，标准留着并照常核对 %s', async (_, command, doer) => {
  const at = await project(), groups = at.open()
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockImplementation(async (_host, _folder, _agent, prompt) =>
    JSON.stringify({ items: [{ id: /"id":"([a-f0-9-]+)"/u.exec(prompt)![1], state: 'met', text: '写法统一了。', proof: { path: '页面', start: 1, end: 1 } }] }))
  await groups.say(key, events('【标准】\n- 代码写法统一', hook('改', 'Bash', command)))
  // 群里报出标准时，开工前的内容已经记好。
  await until(async () => expect((await groups.chat(key))!.messages.some(m => m.text.includes('做到什么算完'))).toBe(true))
  await until(async () => expect(await readFile(join(at.dir, '答复'), 'utf8')).toContain('改'))
  await writeFile(join(at.dir, '页面'), '新写法')
  ;(groups as any).live.get(key).child.stdout.emit('data', [{ type: 'assistant', message: { content: [{ type: 'text', text: '【汇报】好了' }] } }, end].map(row => JSON.stringify(row)).join('\n') + '\n')
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.acceptance).toMatchObject({ items: [{ state: 'met' }], doer }))
  expect(ask).toHaveBeenCalledOnce()
})

it('副本重跑没通过不作证，派活正式检查没通过仍可证明没做到', async () => {
  const at = await project()
  await gateRecord(at, '正式失败', 1)
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at).replace('"met"', '"unmet"'))
  await at.run('正式')
  expect(at.task.items[0]?.state).toBe('unmet')
  await writeFile(join(at.dir, '页面'), '改了')
  vi.spyOn(automations, 'runCheck').mockResolvedValue({ state: 'fix', text: '重跑失败' })
  await new TaskCheck().run(at.host, at.book, 'a', '重跑', 1, at.dir, at.dir)
  expect.soft(ask.mock.calls[1]![3]).not.toContain('重跑失败')
  expect(at.task.items[0]?.state).toBe('unsure')
})

it('改动和检查记录在同一时刻写下，记录仍然算数', async () => {
  const at = await project(), page = join(at.dir, '页面'), record = join(at.home, 'agent-tools/runs/codex-worker/2')
  await gateRecord(at, '通过')
  // 找一个两种毫秒换算差出零头的时刻。
  let time = 1_797_948_000.0001
  for (;; time += 0.0137) {
    await utimes(page, time, time)
    if ((await stat(page)).mtimeMs > Number((await stat(page, { bigint: true })).mtimeNs) / 1e6) break
  }
  for (const name of ['gate-card.json', 'gate.log', 'gate.json']) await utimes(join(record, name), time, time)
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  await at.run('核对')
  expect(ask.mock.calls[0]![3]).toContain('派活检查')
  expect(at.task.items[0]?.state).toBe('met')
})

it('普通变量和本机地址可以作证，检查记录先遮挡，凭据值整条丢弃', async () => {
  const at = await project()
  const proof = () => fileProof(at.dir, { path: '页面', start: 1, end: 1 }, 'claude', '找到了。')
  for (const line of ['function show(key: number, tokens: string[]) {}', 'const tokens = result.tokens', 'http://localhost:3000 127.0.0.1']) {
    await writeFile(join(at.dir, '页面'), line)
    expect.soft(await proof()).toMatchObject({ raw: line })
  }
  await writeFile(join(at.dir, '页面'), 'const token = "不应该出现"')
  expect(await proof()).toBeUndefined()
  await gateRecord(at, '在 localhost 和 127.0.0.1 通过，目录 /Users/test/demo')
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  await at.run('正式')
  expect.soft(ask.mock.calls[0]![3]).not.toMatch(/localhost|127\.0\.0\.1|\/Users\/test/u)
  expect((await AcceptanceBook.load(at.path)).view('a')!.items[0]).toMatchObject({ state: 'met', proof: [{ raw: expect.stringContaining('已隐藏') }] })
})

it('检查里真有凭据整条不用', async () => {
  const at = await project()
  await gateRecord(at, '通过但有密码：示例值')
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockResolvedValue(answer(at))
  await at.run('核对')
  expect(ask.mock.calls[0]![3]).not.toContain('通过但有')
  expect(at.task.items[0]?.state).toBe('unsure')
})

it.each(['新文件夹', '新文件夹还没提交过', '子模块'])('里面套着的另一个版本库（%s）改了内容也算改动，只提交不算；同一项目的内层工作树不算', async reason => {
  const at = await project(), inner = { ...at, dir: join(at.dir, '工具') }
  await mkdir(join(inner.dir, '深'), { recursive: true })
  git(inner, 'init', '-q')
  await writeFile(join(inner.dir, '深/代码'), '一')
  if (reason !== '新文件夹还没提交过') { git(inner, 'add', '.'); git(inner, 'commit', '-qm', '工具') }
  git(at, 'add', ...(reason === '子模块' ? ['页面', '工具'] : ['页面']))
  git(at, 'commit', '-qm', '初稿')
  const state = () => codeState(at.dir, at.home), first = await state()
  expect((await state()).stamp).toBe(first.stamp)
  await writeFile(join(inner.dir, '深/代码'), '二')
  const changed = await state()
  expect(changed.stamp).not.toBe(first.stamp)
  expect(changed.paths).toContain('工具/深/代码')
  expect(changed.last).toBeGreaterThanOrEqual((await stat(join(inner.dir, '深/代码'))).mtimeMs)
  git(inner, 'add', '.')
  git(inner, 'commit', '-qm', '改了工具')
  const saved = await state()
  expect(saved.stamp).toBe(changed.stamp)
  expect(saved.paths).toContain('工具')
  git(at, 'worktree', 'add', '-q', '--detach', '另一份')
  await writeFile(join(at.dir, '另一份/页面'), '别的活')
  expect((await state()).stamp).toBe(changed.stamp)
})

it('这件事只改了里面套着的版本库，做完也会核对', async () => {
  const at = await project(), inner = { ...at, dir: join(at.dir, '工具') }
  await mkdir(inner.dir)
  git(inner, 'init', '-q')
  await writeFile(join(inner.dir, '代码'), '一')
  const start = await codeState(at.dir, at.home)
  at.task.before = start.stamp
  await writeFile(join(inner.dir, '代码'), '二')
  await at.run('第一轮')
  expect(at.task.stamp).not.toBe(undefined)
  expect(at.task.items[0]!.state).not.toBe('open')
})

it('单个文件读不了时仍有稳定摘要，其他内容变化照常识别', async () => {
  const at = await project(), path = join(at.dir, '读不到')
  await writeFile(path, '不读')
  const open = fs.open
  vi.spyOn(fs, 'open').mockImplementation((file, flags, mode) => file === path
    ? Promise.reject(Object.assign(new Error('拒绝读取'), { code: 'EACCES' })) : open(file, flags, mode))
  syncBuiltinESMExports()
  const state = async () => (await codeState(at.dir, at.home)).stamp
  const first = await state()
  expect(await state()).toBe(first)
  await writeFile(join(at.dir, '页面'), '改了')
  expect(await state()).not.toBe(first)
})

it('大小和修改时间没变不重复读文件，变了才重读', async () => {
  const at = await project(), path = join(at.dir, '页面')
  const open = vi.spyOn(fs, 'open')
  syncBuiltinESMExports()
  const reads = () => open.mock.calls.filter(([file]) => file === path).length
  const first = await codeState(at.dir, at.home)
  await codeState(at.dir, at.home)
  expect.soft(reads()).toBe(1)
  await writeFile(path, '单价')
  expect((await codeState(at.dir, at.home)).stamp).not.toBe(first.stamp)
  expect(reads()).toBe(2)
})

it('没有版本记录时群里只说明一次，重开也不重复', async () => {
  const at = await setup(), groups = at.open()
  await groups.say(key, events('【标准】\n- 能付款', hook('写'), '【汇报】好了', end))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.state).toBe('done'))
  await until(() => expect(groups.count).toBe(0))
  const notes = async (g: typeof groups) => (await g.chat(key))!.messages.filter(m => m.kind === 'status' && /没法核对/u.test(m.text))
  expect(await notes(groups)).toHaveLength(1)
  await groups.shutdown()
  const again = at.open()
  await again.resume()
  await until(() => expect(again.count).toBe(0))
  expect(await notes(again)).toHaveLength(1)
})

it('分工和单列里超过六十字都在群里提醒', async () => {
  const at = await setup(), groups = at.open(), long = '好'.repeat(61)
  await groups.say(key, events('【分工】目标：结算\n- 标准：短句\n- 标准：' + long, '【标准】\n- ' + long, '【总结】好了', end))
  await until(async () => expect((await groups.chat(key))!.tasks[0]?.state).toBe('done'))
  const chat = (await groups.chat(key))!
  expect(chat.messages.filter(m => m.kind === 'status' && /60 字/u.test(m.text))).toHaveLength(2)
  expect(chat.tasks[0]?.acceptance?.items.map(i => i.text)).toEqual(['短句'])
})

it('启动时只清理本监控台登记且空闲的临时副本', async () => {
  const at = await setup()
  await mkdir(at.store)
  vi.stubEnv('TMPDIR', at.home)
  try {
    const create = async (suffix: string, active = false, foreign = false) => {
      const name = 'agent-monitor-accept-' + suffix, path = join(at.home, name)
      await mkdir(path)
      const info = await stat(path, { bigint: true })
      const receipt = join(at.store, name)
      if (!foreign) await writeFile(receipt, info.dev + ':' + info.ino)
      if (active) await writeFile(receipt + '.lock', process.pid + '\n')
      return path
    }
    const stale = await create('ABC123'), active = await create('ABC124', true), foreign = await create('ABC125', false, true)
    await at.open().resume()
    await expect(stat(stale)).rejects.toThrow()
    expect((await stat(active)).isDirectory()).toBe(true)
    expect((await stat(foreign)).isDirectory()).toBe(true)
  } finally { vi.unstubAllEnvs() }
})

async function observedProject(criterion = '测试全部通过') {
  const at = await project(), groups = at.open()
  await writeFile(join(at.dir, '.git/info/exclude'), '答复\n产物\n')
  const bash = (id: string, command: string, content: unknown, is_error = false, parent_tool_use_id?: string,
    cwd = at.dir, run_in_background = false) => {
    const input = { command, run_in_background }
    const before = hook('问' + id, 'Bash', command)
    Object.assign(before.request.input, { tool_use_id: id, cwd, tool_input: input })
    return [
      { type: 'assistant', parent_tool_use_id, message: { content: [{ type: 'tool_use', id, name: 'Bash', input }] } },
      before,
      { type: 'user', parent_tool_use_id, message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error }] } },
    ] as const
  }
  at.disabled.push('codex', 'antigravity')
  await groups.say(key, events('【分工】目标：改页面\n- 标准：' + criterion, hook('写'), end))
  await until(async () => expect(await readFile(join(at.dir, '答复'), 'utf8')).toContain('写'))
  await writeFile(join(at.dir, '页面'), '改过的金额')
  const finish = async (rows: unknown[], g = groups) => {
    await g.say(key, events(...rows, '【总结】交回', end))
    const current = async () => (await g.chat(key))!.tasks[0]!.acceptance
    await until(async () => expect((await current())?.checkedAt).toBeDefined())
    return (await current())!.items[0]
  }
  return { ...at, groups, finish, bash }
}

it('运行记录取总负责实际结果，输出遮挡后编号交给核对者，界面标监控台，不在项目重跑', async () => {
  const at = await observedProject()
  at.disabled.length = 0
  const rerun = vi.spyOn(automations, 'runCheck')
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockImplementation(async (_host, _folder, _agent, prompt) =>
    JSON.stringify({ items: [{ id: /"id":"([a-f0-9-]+)"/u.exec(prompt)![1], state: 'met', text: '全部通过。', proof: 1 }] }))
  const item = await at.finish([...at.bash('一', 'npm test', 'localhost 通过了 12 项'),
    ...at.bash('二', 'npm run check', '密码：不该传出去'), ...at.bash('三', 'echo npm test', '假通过')])
  const prompt = ask.mock.calls[0]![3]
  expect(prompt).toContain('监控台看到的运行结果')
  expect(prompt).not.toMatch(/localhost|不该传出去|假通过/u)
  expect(item).toMatchObject({ state: 'met', proof: [{ by: 'monitor', kind: 'test', raw: expect.stringMatching(/npm test\n.*已隐藏.*12/u) }] })
  expect(rerun).not.toHaveBeenCalled()
})

it('运行记录按调用配对，子助手最后一次失败覆盖先前通过，不听口头汇报', async () => {
  const at = await observedProject()
  const [start, before, result] = at.bash('子', 'npm test', [{ type: 'text', text: 'Exit code 1\n最后出错了' }], true, '代理')
  const [other, ask, done] = at.bash('另', 'pnpm typecheck', '类型正常')
  const item = await at.finish([...at.bash('先', 'npm test', '先前成功'), start, other, before, ask, result, done, '【汇报】测试通过了'])
  expect(item).toMatchObject({ state: 'unmet', proof: [{ by: 'monitor', raw: 'npm test\nExit code 1\n最后出错了' }] })
})

it('轮到乙时，甲的后台帮手写文件、跑检查：查的是甲的标准，结果也只作甲的依据', async () => {
  const at = await observedProject(), book: AcceptanceBook = await (at.groups as any).book(key), [first] = book.tasks.keys()
  const start = { type: 'system', subtype: 'task_started', task_id: '甲的帮手', tool_use_id: '派', task_type: 'local_agent' }
  await at.groups.say(key, events({ type: 'assistant', message: { content: [{ type: 'tool_use', id: '派', name: 'Agent', input: {} }] } }, start,
    { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: '甲的帮手' }] }, end))
  const rows = [...at.bash('跑检查', 'npm test', '完成', false, '派'), hook('帮手写')]
  for (const row of rows) if ('request' in row) Object.assign(row.request.input, { agent_id: '甲的帮手', tool_use_id: row.request_id === '帮手写' ? '写一处' : '跑检查' })
  expect(await at.groups.say(key, events(...rows, '【汇报】乙在做', end), undefined, [], false, undefined, undefined, 'new')).toBe('ok')
  await until(async () => expect((await at.said(at.groups)).at(-1)?.[2]).toBe('乙在做'))
  const answers = await readFile(join(at.dir, '答复'), 'utf8')
  expect(answers).toContain('帮手写')
  expect(answers).not.toContain('还没列标准')
  expect([...book.tasks].filter(([, task]) => task.observed?.length).map(([id]) => id)).toEqual([first])
})

it.each([
  ['npm test | tail', 'Tests  12 passed', 'unsure'],
  ['npm test 2>&1 | grep Tests', 'Tests  1 failed | 12 passed', 'unmet'],
  ['npm test || true', '# pass 5\n# fail 0', 'unsure'],
  ['npm test ; true', '正常结束', 'unsure'],
  ['npm test | tail', '通过了', 'unsure'],
  ['npm test || true', '用时 3 秒', 'unsure'],
  ["npm test | grep -E 'passed|failed'", 'Tests: 2 failed, 10 passed', 'unmet'],
  ['npm test | tail', '3 tests passed', 'unsure'],
  ['pnpm run build', '构建完成', 'unsure'],
  // 真跑时的写法：写文件、跑检查、提交连成一条。
  ["cat > 换算.mjs <<'E'\nconst 甲 = `a` && 1 | 2\nE\nnpm test", '# pass 5\n# fail 0', 'unsure'],
  ['git merge -q --ff-only 分支 && npm test 2>&1 | grep -E "pass|fail"; git status -sb; git log --oneline -2; pwd', 'ℹ pass 5\nℹ fail 0', 'unsure'],
  ['npm test; git status -s', '✔ 12 errors 也能处理\n# pass 5\n# fail 0', 'unsure'],
  ['npm test; git status -s', '正常结束', 'unsure'],
  ['npm test && node 生成.mjs', '# pass 5\n# fail 0', 'unsure'],
  ['npm test; echo 1 > 页面', '# pass 5\n# fail 0', 'unsure'],
  ["cat > 说明 <<'E'\nnpm test\nE\necho 好了", '# pass 5\n# fail 0', 'unsure'],
  ['cd . && npm test', '好了', 'met'],
  ['cd /tmp && npm test', '好了', 'unsure'],
  ['cd "$d"; npm test', '# pass 5\n# fail 0', 'unsure'],
  ['(cd /tmp && npm test); git status', '# pass 5\n# fail 0', 'unsure'],
])('运行记录只认前台正常退出，混跑只认明确失败 %s %s', async (command, output, state) => {
  const at = await observedProject()
  expect(await at.finish(at.bash('实测', command, output))).toMatchObject({ state })
})

it('运行记录不接受口头通过、错配、普通命令和最后一次无法核实的结果', async () => {
  const at = await observedProject()
  expect(await at.finish(['【汇报】npm test 100 passed', at.bash('甲', 'npm test', '')[0], at.bash('乙', 'npm test', '')[2],
    ...at.bash('丙', 'echo npm test', '100 passed'), ...at.bash('丁', 'npm test', '3 passed'),
    ...at.bash('戊', 'npm test | tail', '用时 5 秒')])).toMatchObject({ state: 'unsure' })
})

it.each([true, false])('运行记录随事重开，核对内容，提交后再改动 %s', async change => {
  const at = await observedProject()
  await at.groups.say(key, events(...at.bash('一', 'npm test', '检查完毕'), '【汇报】已检查', end))
  await until(async () => expect((await at.said(at.groups)).at(-1)?.[2]).toBe('已检查'))
  await at.groups.shutdown()
  git(at, 'add', '.')
  git(at, 'commit', '-qm', '提交同样的内容')
  git(at, 'switch', '-qc', '相同内容')
  if (change) await writeFile(join(at.dir, '页面'), '新内容')
  const again = at.open()
  await again.resume()
  expect(await at.finish([], again)).toMatchObject({ state: change ? 'unsure' : 'met' })
})

it('运行记录存盘只保留最近八条和输出末尾，敏感内容在截断前检查', async () => {
  const at = await observedProject()
  const rows = Array.from({ length: 9 }, (_, i) => at.bash(String(i), 'npm test -- ' + i, '本轮结果' + i))
  rows.push(at.bash('敏感', 'npm run test', '密码：绝不保留' + '字'.repeat(4100) + '敏感尾部'))
  for (let i = 0; i < rows.length; i += 2) {
    await at.groups.say(key, events(...rows.slice(i, i + 2).flat(), '【汇报】已检查' + i, end))
    await until(async () => expect((await at.said(at.groups)).at(-1)?.[2]).toBe('已检查' + i))
  }
  await at.finish(at.bash('长', 'node --test', '不保留开头' + '字'.repeat(4100) + '保留结尾'))
  const file = (await fs.readdir(at.store)).find(file => file.endsWith('.acceptance.json'))!
  const saved = await readFile(join(at.store, file), 'utf8')
  expect(saved).toContain('保留结尾')
  expect(saved).toContain('本轮结果2')
  expect(saved).not.toMatch(/本轮结果[01]|不保留开头|绝不保留|敏感尾部/u)
})

it('运行记录能独立核对构建和类型检查，不把构建通过当作测试通过', async () => {
  const at = await observedProject('构建通过\n- 标准：类型检查通过')
  await at.finish([...at.bash('类型', 'node_modules/.bin/tsc -p tsconfig.json', 'Exit code 2', true), ...at.bash('构建', 'pnpm run build', '构建完成')])
  expect((await at.groups.chat(key))!.tasks[0]!.acceptance!.items.map(i => i.state)).toEqual(['met', 'unmet'])
})

it('运行记录交给核对者时允许引用第二条，重跑失败后不再送出旧的通过结果', async () => {
  const at = await observedProject()
  at.disabled.length = 0
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockImplementation(async (_host, _folder, _agent, prompt) =>
    JSON.stringify({ items: [{ id: /"id":"([a-f0-9-]+)"/u.exec(prompt)![1], state: 'unmet', text: '仍有失败。', proof: 2 }] }))
  const item = await at.finish([...at.bash('初次', 'npm test', '旧的通过结果'), ...at.bash('另', 'pnpm typecheck', '类型正常'),
    ...at.bash('再跑', 'npm test 2>&1 | tail', '3 failed')])
  expect(ask.mock.calls[0]![3]).not.toContain('旧的通过结果')
  expect(item).toMatchObject({ state: 'unmet', proof: [{ by: 'monitor', raw: expect.stringContaining('3 failed') }] })
})

it.each([
  ['time npm test', 'Tests  12 passed'],
  ['timeout 60 npm test', '12 passed'],
  ['npm test &', '12 passed'],
  ['npm test > log', '12 passed'],
  ['npm test', 'Tests  12 passed\nCommand running in background with ID: b1234. Output is being written to: /tmp/log'],
  ['npm test', 'Tests  12 passed\n<persisted-output>\nOutput too large (42KB). Full output saved to: /tmp/log\n</persisted-output>'],
  ['npm test', 'Permission to use Bash has been denied.', true],
  ['npm test', '中间输出\nExit code 1', true],
  ['npm test', 'Tests  12 passed', false, true],
  ['npm test', 'Tests  12 skipped (12)'],
])('最新结果不明就清掉这件事的旧通过 %s %s', async (command, output, error, background) => {
  const at = await observedProject()
  expect(await at.finish([...at.bash('旧', 'pnpm test', '12 passed'),
    ...at.bash('新', command, output, error, '子', at.dir, background)])).toMatchObject({ state: 'unsure' })
})

it('提到检查不影响已有通过，指令名必须完整匹配', async () => {
  const at = await observedProject()
  const mentions = ['echo npm test', 'echo "npm test && npm test"', "printf '%s' 'npm test | tail'", 'git log --grep "npm test"',
    'echo ./npm test', "cat <<'EOF'\nnpm test\nEOF", 'npm run check-updates', 'npm run test-other', 'node --test-reporter tap']
  for (const command of mentions) expect(observedCommand(command), command).toBeUndefined()
  expect(await at.finish([...at.bash('旧', 'npm test', '12 passed'),
    ...mentions.flatMap((command, i) => at.bash(String(i), command, '3 failed'))])).toMatchObject({ state: 'met' })
})

it.each([
  ['npm test', '', 'met'], ['CI=1 pnpm test 2>&1', '正常结束', 'met'],
  ['cd . && npm test && node --test', '# tests 2\n# pass 2', 'met'],
  ['npm test -- tests/a.test.ts', 'Tests  12 passed', 'unsure'],
  ['npm test --if-present', '完成', 'unsure'],
  ['npm test', 'Exit code 1\nTests  1 failed', 'unmet'],
  ['node --test', 'ℹ tests 0\nℹ pass 0\nℹ fail 0', 'unsure'],
])('整条命令和实际返回决定能否自动采信 %s %s', async (command, output, state) => {
  const at = await observedProject()
  expect(await at.finish(at.bash('实测', command, output))).toMatchObject({ state })
})

it('完整路径在本项目里就认，和相对写法算同一条', async () => {
  const at = await observedProject()
  at.disabled.length = 0
  await mkdir(join(at.dir, '测试'))
  await writeFile(join(at.dir, '测试/甲.test.mjs'), '')
  const prompts: string[] = []
  vi.spyOn(ReadOnlyProcess.prototype, 'run').mockImplementation(async (_host, _folder, _agent, prompt) => {
    prompts.push(prompt)
    return JSON.stringify({ items: [{ id: /"id":"([a-f0-9-]+)"/u.exec(prompt)![1], state: 'met', text: '通过。', proof: 1 }] })
  })
  // 先用相对写法失败，再用完整路径跑通，后一次替掉前一次。
  expect(await at.finish([...at.bash('一', 'node --test 测试/甲.test.mjs', '# pass 0\n# fail 1', true),
    ...at.bash('二', `node --test "${join(at.dir, '测试/甲.test.mjs')}"`, '# tests 1\n# pass 1\n# fail 0')]))
    .toMatchObject({ state: 'met', proof: [{ raw: expect.stringContaining('node --test 测试/甲.test.mjs') }] })
  expect(prompts[0]).not.toContain(at.dir)
  expect(prompts[0]).not.toContain('# fail 1')
})

it.each(['外面.test.mjs', '没有.test.mjs'])('完整路径指到项目外面或文件不存在，不算依据 %s', async file => {
  const at = await observedProject()
  await writeFile(join(at.home, '外面.test.mjs'), '')
  expect(await at.finish([...at.bash('旧', 'npm test', '12 passed'),
    ...at.bash('新', 'node --test ' + join(at.home, file), '# tests 1\n# pass 1\n# fail 0')])).toMatchObject({ state: 'unsure' })
})

it('筛选结果标明范围并传给核对者', async () => {
  const at = await observedProject('首页测试通过')
  at.disabled.length = 0
  const ask = vi.spyOn(ReadOnlyProcess.prototype, 'run').mockImplementation(async (_host, _folder, _agent, prompt) =>
    JSON.stringify({ items: [{ id: /"id":"([a-f0-9-]+)"/u.exec(prompt)![1], state: 'met', text: '首页通过。', proof: 1 }] }))
  expect(await at.finish(at.bash('一', 'pnpm exec vitest run tests/home.test.ts', 'Tests  1 passed (1)')))
    .toMatchObject({ state: 'met', proof: [{ raw: expect.stringContaining('只跑了一部分') }] })
  expect(ask.mock.calls[0]![3]).toContain('只跑了一部分')
})

it.each(['无询问', '缺目录', '别处', '切回', '链接'])('按子助手调用编号核对命令开始目录 %s', async mode => {
  const at = await observedProject()
  await symlink(at.dir, join(at.home, '链接'))
  const [start, before, result] = at.bash('子', mode === '切回' ? 'cd shop && npm test' : 'npm test', '完成', false, '代理',
    mode === '缺目录' ? '' : mode === '链接' ? join(at.home, '链接') : at.home)
  const [, other] = at.bash('别的', 'npm test', '完成')
  expect(await at.finish([start, ...(mode === '无询问' ? [] : [before]), other, result]))
    .toMatchObject({ state: ['切回', '链接'].includes(mode) ? 'met' : 'unsure' })
})

it.each(['页面', '产物'])('前台执行期间修改%s，只有忽略的产物不影响取证', async file => {
  const at = await observedProject()
  const [start, before, result] = at.bash('长检查', 'npm test', '完成')
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const read = changes.acceptanceState
  vi.spyOn(changes, 'acceptanceState').mockImplementationOnce(async (...args) => {
    const state = await read(...args)
    ready.resolve()
    await release.promise
    return state
  })
  try {
    await at.groups.say(key, events(before, start, '【汇报】运行中', end))
    await ready.promise
    // 即使摘要还没返回，工具也已经获准运行。
    await until(async () => expect(await readFile(join(at.dir, '答复'), 'utf8')).toContain('问长检查'))
    await writeFile(join(at.dir, file), '检查期间写入')
  } finally { release.resolve() }
  expect(await at.finish([result])).toMatchObject({ state: file === '页面' ? 'unsure' : 'met' })
})

function outcome(command: string, output = '', error = false) {
  const run = observedCommand(command)
  expect(run, command).toBeDefined()
  return observedOutcome(run!, output, error)
}

it('前台只允许环境变量、切到项目、检查之间的短路与和末尾合并输出', () => {
  expect(outcome('cd "项目 甲" && CI=1 npm test && pnpm typecheck 2>&1')).toBe(true)
  expect(outcome('env CI=1 npm run test')).toBe(true)
  expect(outcome('npm test 2>&1\n')).toBe(true)
  for (const command of ['npm test | tail', 'npm test; true', 'npm test || true', 'npm test\ngit status', 'npm test >>a',
    'npm test 2>/dev/null', 'npm test < input', "npm test <<'E'\n文字\nE", 'npm test $(pwd)', 'npm test `pwd`',
    'npm test &', 'npm test && git status', 'git status && npm test', 'time npm test', 'timeout 60 npm test',
    'cat <<E\n文字\nE\nnpm test', 'npm test 2>&1 | grep pass', 'echo ok | npm test']) {
    expect(outcome(command, 'Tests  12 passed (12)'), command).toBeUndefined()
  }
  for (const output of ['# tests 4\n# pass 3\n# fail 1', 'ℹ pass 3\nℹ fail 1', '3 passed, 1 failed in 0.3s',
    'Tests: 1 failed, 2 passed, 3 total', 'test result: FAILED. 1 passed; 1 failed;', '通过 3，失败 1']) {
    expect(outcome('npm test | tail', output), output).toBe(false)
  }
  expect(outcome('npm test | tail', '✔ 12 errors 也能处理\n# pass 5\n# fail 0')).toBeUndefined()
})

it('工具提示在任意一行都作废，普通测试名和中间输出不算工具提示', () => {
  for (const line of ['Command running in background with ID: abc. Output is being written to: /tmp/a',
    'Command did not complete within 2m 0s timeout. It has been moved to the background.',
    'Command did not complete within its 120s timeout and was moved to the background (ID: abc). Output is being written to: /tmp/a',
    'Command timed out after 2m 0s', 'Command was moved to the background with ID: abc', 'Command was manually backgrounded by the user.',
    '[Request interrupted by user for tool use]', "The user doesn't want to proceed with this tool use.",
    '<persisted-output>\nOutput too large (35.5KB). Full output saved to: /tmp/result\n</persisted-output>']) {
    expect(outcome('npm test', 'Tests  1 passed (1)\n' + line), line).toBeUndefined()
    expect(outcome('npm test', 'Exit code 1\n' + line, true), line).toBeUndefined()
  }
  expect(outcome('npm test', '✔ Command running in background\n日志 did not complete within 1s timeout\nExit code 1\n# pass 2')).toBe(true)
  expect(outcome('npm test', 'Error: 执行中断\nTests  2 failed', true)).toBeUndefined()
  expect(outcome('npm test', 'Exit code 1\nTests  2 failed', true)).toBe(false)
  for (const code of [124, 130, 137, 143, 144]) expect(outcome('npm test', `Exit code ${code}\n正在跑`, true), String(code)).toBeUndefined()
})

it('没有执行测试的各家汇总不能证明通过，确有用例执行或没有计数的成功命令仍有效', () => {
  for (const output of ['# tests 0\n# suites 0\n# pass 0\n# fail 0', 'ℹ tests 4\nℹ pass 0\nℹ skipped 4',
    '# tests 3\n# skipped 3', 'No test files found, exiting with code 0', 'No tests found, exiting with code 0',
    'Tests: 0 total', 'Tests  2 skipped (2)', '?   example/demo   [no test files]',
    'ok  example/demo  0.012s [no tests to run]', 'running 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored;',
    '================ no tests ran in 0.01s ================', 'collected 0 items']) {
    expect(outcome('npm test', output), output).toBeUndefined()
  }
  for (const output of ['# tests 3\n# pass 2\n# skipped 1', 'Tests  2 passed | 1 skipped (3)',
    'test result: ok. 2 passed; 0 failed;\ntest result: ok. 0 passed; 0 failed;', '正常结束', '耗时 0.2 秒',
    '?   example/demo   [no test files]\nok  example/other  0.012s']) expect(outcome('npm test', output), output).toBe(true)
})

it('只列出或只显示配置、没有真跑的写法不算通过', () => {
  for (const command of ['pytest --collect-only', 'pytest --co -q', 'tsc --showConfig', 'tsc --listFilesOnly', 'jest --listTests',
    'go test -list .', 'cargo test --no-run', 'tsc --build --clean', 'npm test --dry-run']) {
    expect(outcome(command), command).toBeUndefined()
  }
})

it('版本、帮助、可跳过和跨目录参数不留证据，详细模式和筛选参数分开处理', () => {
  for (const args of ['--version', '--help', '-h', '-v', '--if-present', '--passWithNoTests', '--prefix other',
    '--root=foo', '--cwd .', '--dir=.', '-C other', '--manifest-path Cargo.toml', '../other',
    '--config=../other', '--config="/tmp/other"', 'src/../../other']) {
    expect(outcome('npm test ' + args), args).toBeUndefined()
  }
  for (const command of ['go test -v', 'pytest -v', 'cargo test -v', 'vitest run', 'node --test',
    'tsc -p tsconfig.json', 'npx tsc --noEmit -p tsconfig.json']) {
    expect(observedCommand(command), command).toMatchObject({ partial: false, excluded: false })
  }
  for (const command of ['npm test -- --verbose', 'vitest run file.ts', 'jest -t abc', 'pytest -k abc',
    'npm run test:unit', 'npm test --grep=abc', 'vitest --project=web', 'go test ./pkg', 'cargo test -p pkg', 'tsc -p tsconfig.test.json']) {
    expect(observedCommand(command), command).toMatchObject({ partial: true, excluded: false })
  }
})

it('两万字命令和三万字输出各组在三百毫秒内处理完，不回溯查找正文结束符', () => {
  for (const [args, output] of [['<<a'.repeat(2000), '1'.repeat(30000)], ['<<a'.repeat(6663), 'Tests  ' + '1'.repeat(29993)],
    ['"'.repeat(19990), ' '.repeat(30000)], ['a'.repeat(19991), 'Tests  ' + '1 '.repeat(14996)],
    ['<<a'.repeat(2000), 'ok' + ' '.repeat(29997) + 'x']]) {
    const start = performance.now()
    const run = observedCommand('npm test ' + args)!
    observedOutcome(run, output, false)
    expect(performance.now() - start).toBeLessThan(300)
  }
})
