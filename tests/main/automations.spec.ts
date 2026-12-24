import { execFileSync, spawnSync } from 'node:child_process'
import { chmod, mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lateGrace, plainError, runCheck } from '../../src/main/automations.ts'
import { DraftStore } from '../../src/main/draft-store.ts'
import { autoAnswer, lookProfile, lookShell } from '../../src/main/look-only.ts'
import { maxCheckText, maxRules, permitOptions, type AutoDraft, type AutoResult } from '../../src/shared/dispatch.ts'
import { setup, until } from './groups-fixture.ts'
import { besideCache, besideVenv, handWritten, lostRepos, strayBranch, type Lost } from './lost-fixture.ts'

// 套了沙箱的测试环境不能再起系统沙箱。只替换检查进程，保留真实管道、退出信号和 Git 工作树。
const fake = vi.hoisted(() => ({ checks: [] as string[], script: '', broken: 0 }))
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return { ...real, spawn(file: string, args: string[], options: object) {
    if (file === '/usr/bin/sandbox-exec' && fake.script) {
      fake.checks.push(args.at(-1)!)
      // 第几次检查起不来。
      if (fake.checks.length === fake.broken) throw Object.assign(new Error('spawn EAGAIN'), { code: 'EAGAIN' })
      return real.spawn(process.execPath, ['-e', fake.script], options)
    }
    return real.spawn(file, args, options)
  } }
})

// 等额度时每次隔一分钟，测试里由用例放行，不真等。
const minute = vi.hoisted(() => ({ waits: [] as { go: () => void; aborted: boolean }[] }))
vi.mock('node:timers/promises', async importOriginal => {
  const real = await importOriginal<typeof import('node:timers/promises')>()
  return { ...real, setTimeout: (ms: number, value?: unknown, options?: { signal?: AbortSignal }) => ms !== 60_000 ? real.setTimeout(ms, value, options) : new Promise<void>((resolve, reject) => {
    const wait = { go: resolve, aborted: false }
    options!.signal!.addEventListener('abort', () => { wait.aborted = true; reject(options!.signal!.reason) })
    minute.waits.push(wait)
  }) }
})

beforeEach(() => {
  minute.waits = []
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  fake.checks = []
  fake.script = ''
  fake.broken = 0
})
afterEach(() => vi.unstubAllEnvs())

const parent = 'cg-1'
const draft = { time: '09:00', kind: 'say', text: '做一遍' } as const
const check = { time: '09:00', kind: 'check', command: 'pnpm test' } as const
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const ok = { agent: 'claude', state: 'ok', left: 90, window: '5h' } as const

async function project(input: AutoDraft = draft, files: string[] = []) {
  const at = await setup()
  git(at.dir, 'init', '-q', '-b', 'main')
  git(at.dir, 'config', 'user.name', '测试')
  git(at.dir, 'config', 'user.email', 'test@example.com')
  for (const file of ['原文', ...files]) await writeFile(join(at.dir, file), '原文')
  git(at.dir, 'add', '-A')
  git(at.dir, 'commit', '-qm', '初始')
  at.quotas.mockResolvedValue([ok])
  const clock = new Date(2026, 11, 10, 8, 59)
  const open = () => at.open(() => +clock, undefined, 2000, 2000)
  const groups = open()
  const id = (await groups.saveRule(parent, input))![0]!.id
  const run = () => groups.runRule(parent, id)
  const last = async (state: AutoResult['state'], owner = groups) => {
    await until(async () => expect((await owner.rules(parent))![0]!.last?.state).toBe(state))
    return (await owner.rules(parent))![0]!.last!
  }
  const thing = async (key: string) => (await groups.groups())!.groups.find(row => row.key === key)!
  return { ...at, groups, clock, open, id, run, last, thing }
}

it('只收群的有效规则，串行写入、排序、限制条数，坏文件保持原样', async () => {
  const { groups, store, id } = await project()
  for (const key of ['thing:x', '不存在']) expect(await groups.saveRule(key, draft)).toBeNull()
  for (const row of [{ ...draft, text: ' ' }, { ...draft, time: '9:00' }, { ...draft, time: '24:00' }, { ...draft, text: 'a\0b' },
    { ...check, command: 'x'.repeat(maxCheckText + 1) }, { ...check, text: '多余' }]) expect(await groups.saveRule(parent, row)).toBeNull()
  await Promise.all(Array.from({ length: maxRules }, () => groups.saveRule(parent, { ...check, time: '08:00', command: ' 检查 ' })))
  const rules = await groups.rules(parent)
  expect(rules).toHaveLength(maxRules)
  expect(rules![0]).toMatchObject({ command: '检查' })
  expect(await groups.saveRule(parent, draft)).toBeNull()
  expect(await groups.removeRule(parent, id)).toHaveLength(maxRules - 1)
  const file = join(store, 'automations.json')
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  for (const raw of ['{', '{}', '[{"rule":{}}]']) {
    await writeFile(file, raw)
    expect(await groups.rules(parent)).toBeNull()
    expect(await groups.saveRule(parent, draft)).toBeNull()
    await groups.tick()
    expect(await readFile(file, 'utf8')).toBe(raw)
  }
})

it('计时器被系统拖晚几分钟仍照常开工，晚过半小时才算错过', async () => {
  const at = await project()
  at.clock.setHours(9, 8)
  await Promise.all([at.groups.resume(), at.groups.tick()])
  await at.last('done')
  expect(lateGrace).toBe(30 * 60_000)
  expect(at.notify).not.toHaveBeenCalled()
})

it('同一时刻认领一次，已完成重启不重跑，下一天先收掉干净副本', async () => {
  const at = await project()
  at.clock.setHours(9, 4)
  await Promise.all([at.groups.resume(), at.groups.tick()])
  const key = (await at.last('done')).thing!
  expect((await at.thing(key)).thing?.auto).toBe(at.id)
  expect(at.notify).not.toHaveBeenCalled()
  await at.groups.shutdown()
  const again = at.open()
  await again.resume()
  expect(await at.texts()).toEqual([draft.text])
  at.clock.setDate(11)
  await again.tick()
  expect((await at.last('done', again)).thing).not.toBe(key)
  expect((await again.groups())!.groups.find(row => row.key === key)?.thing?.state).toBe('dropped')
  expect(await at.texts()).toEqual([draft.text, draft.text])
})

it('上一件的副本里有没入库的成果时不收掉，说明还有哪些，成果留着', async () => {
  const at = await project()
  await writeFile(join(at.dir, '.git/info/exclude'), '成果/\n')
  at.clock.setHours(9, 4)
  await at.groups.tick()
  const key = (await at.last('done')).thing!, copy = (await at.thing(key)).dir
  await mkdir(join(copy, '成果'))
  await writeFile(join(copy, '成果/日报.pdf'), '日报')
  at.clock.setDate(11)
  await at.groups.tick()
  expect(await at.last('skipped')).toMatchObject({ why: 'active', thing: key, text: expect.stringContaining('成果/日报.pdf') })
  expect(await readFile(join(copy, '成果/日报.pdf'), 'utf8')).toBe('日报')
  expect((await at.thing(key)).thing?.state).toBe('open')
  await until(async () => expect((await at.groups.chat(parent))!.messages.at(-1)!.text).toContain('成果/日报.pdf'))
})

it.each([['根目录有 pyvenv.cfg', 'pyvenv.cfg', '工具/小程序'], ['被忽略的缓存目录里', '工具/CACHEDIR.TAG', '工具/小程序'], ['依赖目录里', undefined, 'node_modules/小程序']] as const)(
  '上一件的副本里有自带版本记录的文件夹（%s），不收掉，写明是哪个', async (_, marker, name) => {
    const at = await project()
    await writeFile(join(at.dir, '.git/info/exclude'), '工具/\nnode_modules/\npyvenv.cfg\n')
    at.clock.setHours(9, 4)
    await at.groups.tick()
    const key = (await at.last('done')).thing!, copy = (await at.thing(key)).dir
    await mkdir(join(copy, name), { recursive: true })
    git(join(copy, name), 'init', '-q')
    await writeFile(join(copy, name, '页面.js'), '辛苦写的代码')
    if (marker) await writeFile(join(copy, marker), '')
    at.clock.setDate(11)
    await at.groups.tick()
    expect(await at.last('skipped')).toMatchObject({ why: 'active', thing: key, text: expect.stringContaining(name + '/') })
    expect(await readFile(join(copy, name, '页面.js'), 'utf8')).toBe('辛苦写的代码')
  })

it('上一件把项目里的文件从版本里拿掉、还没合回，不收掉，两边的文件都在', async () => {
  const at = await project(draft, ['报表'])
  at.clock.setHours(9, 4)
  await at.groups.tick()
  const key = (await at.last('done')).thing!, copy = (await at.thing(key)).dir
  git(copy, 'rm', '-q', '--cached', '报表')
  await writeFile(join(copy, '.gitignore'), '报表\n')
  at.clock.setDate(11)
  await at.groups.tick()
  expect(await at.last('skipped')).toMatchObject({ why: 'active', thing: key })
  for (const dir of [at.dir, copy]) expect(await readFile(join(dir, '报表'), 'utf8')).toBe('原文')
  expect((await at.thing(key)).thing?.state).toBe('open')
})

/** 上一件的副本里留着改动清单看不到的内容，第二天到点再开工：不收掉，写明是哪个。 */
async function keepsLast({ before, work, listed }: Lost) {
  const at = await project()
  await before(at.dir, at.home)
  at.clock.setHours(9, 4)
  await at.groups.tick()
  const key = (await at.last('done')).thing!, copy = (await at.thing(key)).dir
  await work(copy)
  at.clock.setDate(11)
  await at.groups.tick()
  expect(await at.last('skipped')).toMatchObject({ why: 'active', thing: key, text: expect.stringContaining(listed) })
  expect((await at.thing(key)).thing?.state).toBe('open')
  expect((await stat(copy)).isDirectory()).toBe(true)
}

it('上一件换过分支，原来那条分支上还有没进项目的提交，不收掉，写明是哪些', () => keepsLast(strayBranch))
it.each(lostRepos)('上一件的副本里有%s，不收掉，写明是哪个', (_, example) => keepsLast(example))
it.each(handWritten)('上一件的副本里有手写的 %s，不收掉，写明是哪个', (_, example) => keepsLast(example))
it.each([['虚拟环境', besideVenv], ['缓存标记', besideCache]])('上一件的副本里%s旁边有手写的文件，不收掉，写明是哪个', (_, example) => keepsLast(example))

it.each(['没提交过', '提交过'])('上一件的副本文件夹被清理掉以后（助手%s）照常收掉、开新的；提交过的内容留着分支', async reason => {
  const at = await project()
  at.clock.setHours(9, 4)
  await at.groups.tick()
  const key = (await at.last('done')).thing!, copy = (await at.thing(key)).dir, branch = git(copy, 'branch', '--show-current')
  if (reason === '提交过') git(copy, 'commit', '-q', '--allow-empty', '-m', '自动开工的提交')
  await rm(copy, { recursive: true })
  at.clock.setDate(11)
  await at.groups.tick()
  expect((await at.last('done')).thing).not.toBe(key)
  expect((await at.thing(key)).thing?.state).toBe('dropped')
  expect(git(at.dir, 'branch', '--list', branch)).toBe(reason === '提交过' ? branch : '')
  const { text } = (await at.groups.chat(key))!.messages.at(-1)!
  if (reason === '提交过') expect(text).toContain(branch)
  else expect(text).toBe('这件事不要了，副本已经删掉。')
})

it.each([['一直干', 'working'], ['问我', 'waiting']] as const)('%s 时退出，重启记失败，不自动接回，留副本让总指挥接着说', async (text, state) => {
  const at = await project({ ...draft, text })
  at.clock.setHours(9, 0)
  await at.groups.resume()
  await until(async () => expect(await at.texts()).toEqual([text]))
  const before = await at.last(state)
  await at.groups.shutdown()
  const again = at.open()
  await again.resume()
  const result = await at.last('failed', again)
  expect(result.text).toContain('监控台退出')
  expect(result.thing).toBe(before.thing)
  expect((await again.groups())!.groups.find(row => row.key === result.thing)?.thing?.state).toBe('open')
  expect(await at.calls()).toHaveLength(1)
})

it('睡过几天只提醒最近一次，不补跑；暂停、恢复和改时间不追认已过时刻', async () => {
  const at = await project()
  at.clock.setDate(14)
  at.clock.setHours(9, 31)
  await at.groups.tick()
  await at.groups.tick()
  expect((await at.last('missed')).at).toBe(+new Date(2026, 11, 14, 9, 0))
  await until(() => expect(at.notify).toHaveBeenCalledTimes(1))
  expect((await at.groups.pauseRule(parent, at.id, true))![0]).not.toHaveProperty('next')
  at.clock.setDate(15)
  await at.groups.tick()
  await at.groups.pauseRule(parent, at.id, false)
  await at.groups.saveRule(parent, { ...draft, time: '09:05' }, at.id)
  await at.groups.tick()
  expect(at.notify).toHaveBeenCalledTimes(1)
  expect(at.available).not.toHaveBeenCalled()
  await at.groups.pauseRule(parent, at.id, true)
  await at.run()
  await at.last('done')
})

it.each(['low', 'out', '未知'] as const)('Claude 额度%s不开工，其他家有额度也一样', async state => {
  const at = await project({ ...draft, text: '@Codex 来做' })
  at.quotas.mockResolvedValue([{ ...ok, agent: 'codex' }, ...state === '未知' ? [] : [{ ...ok, state }]])
  await at.run()
  expect((await at.last('skipped')).why).toBe(state === '未知' ? 'unread' : 'quota')
  // 手动点的当场告知，读不到和不够分开说。
  await until(async () => expect((await at.said(at.groups)).at(-1)![2]).toBe(state === '未知' ? '自动开工：读不到 Claude 的额度。' : '自动开工：Claude 额度不足。'))
  expect(at.available).not.toHaveBeenCalled()
})

it('群同时三件在干，先判满再看额度', async () => {
  const at = await project()
  for (let i = 0; i < 3; i++) expect((await at.groups.openThing(parent, '一直干')).state).toBe('ok')
  at.quotas.mockResolvedValue([])
  await at.run()
  expect((await at.last('skipped')).why).toBe('full')
})

it('等拍板不能重开，点选项仍受限，自己打字才换普通进程接回同一段会话', async () => {
  const at = await project({ ...draft, text: '问我' })
  await at.run()
  const key = (await at.last('waiting')).thing!
  // 那一轮收尾时会再记一次「等拍板」，等它记完再点，免得盖掉「跳过」。
  await until(() => expect((at.groups as any).live.get(key).idle).toBeDefined())
  await at.run()
  expect((await at.last('skipped')).why).toBe('active')
  const ask = (await at.thing(key)).last!
  expect(await at.groups.say(key, '甲', ask.id)).toBe('ok')
  await at.last('done')
  expect((await at.thing(key)).thing?.auto).toBe(at.id)
  const first = (await at.calls())[0]!
  expect(first.rolesFile.startsWith(at.store + '/')).toBe(true)
  expect(first.args.join(' ')).toContain('--permission-mode default')
  expect(await at.groups.say(key, '接着做')).toBe('ok')
  await at.last('stopped')
  await until(async () => expect(await at.calls()).toHaveLength(2))
  const second = (await at.calls())[1]!
  expect(second.args).not.toContain('--permission-mode')
  expect(second.args.slice(-2)).toEqual(['--resume', first.args.at(-1)])
  expect((await at.thing(key)).thing).not.toHaveProperty('auto')
})

it('检查通过不动用 Claude，也不留下副本和事情', async () => {
  fake.script = 'console.log("通过")'
  const at = await project(check)
  at.quotas.mockResolvedValue([])
  await at.run()
  expect(await at.last('passed')).not.toHaveProperty('thing')
  expect(at.available).not.toHaveBeenCalled()
  expect(at.notify).not.toHaveBeenCalled()
  expect((await at.groups.groups())!.groups).toHaveLength(1)
  expect(await readdir(join(at.home, '.agent-monitor/copies'))).toEqual([])
})

it('检查连续没过，先清掉检查产物，只修两次，发一条拍板', async () => {
  fake.script = 'const fs = require("fs"); fs.writeFileSync("原文","变"); fs.writeFileSync("新文件","新"); console.log("失败详情"); process.exit(1)'
  const at = await project(check)
  await at.run()
  const result = await at.last('stuck')
  expect(result.fixes).toBe(2)
  expect(fake.checks).toEqual(Array(3).fill(check.command))
  expect(await at.texts()).toHaveLength(2)
  expect((await at.texts())[0]).toContain('失败详情')
  const thing = await at.thing(result.thing!)
  expect(await readFile(join(thing.dir, '原文'), 'utf8')).toBe('原文')
  expect(await readdir(thing.dir)).not.toContain('新文件')
  await until(() => expect(at.notify).toHaveBeenCalledTimes(1))
  expect((await at.thing(result.thing!)).last?.kind).toBe('ask')
})

it('检查失败而额度不足，带上去掉控制符的末尾', async () => {
  fake.script = 'for (let i = 0; i < 900; i++) console.log("第" + i + "条过了"); console.log("\\x1b[31m失败\\x1b[0m"); process.exitCode = 1'
  const at = await project(check)
  at.quotas.mockResolvedValue([{ ...ok, state: 'out' }])
  await at.run()
  const result = await at.last('skipped')
  expect(result.why).toBe('quota')
  // 截掉的地方从下一整行开始，不留半行。
  expect(result.text).toMatch(/^第\d+条过了\n[^]*\n第899条过了\n失败$/u)
  expect(result.text!.length).toBeLessThanOrEqual(4000)
  expect(at.available).not.toHaveBeenCalled()
})

it.each(['process.exit(127)', 'process.exit(126)', 'process.kill(process.pid)'])('执行异常不叫 Claude，删副本 %s', async script => {
  fake.script = script
  const at = await project(check)
  await at.run()
  expect(await at.last('failed')).not.toHaveProperty('thing')
  expect(at.available).not.toHaveBeenCalled()
  expect(await readdir(join(at.home, '.agent-monitor/copies'))).toEqual([])
})

it('自动开工的 Claude 和子代理明确放行安全动作，派活和越界写入被拒，其他工具询问', async () => {
  const cases = [
    ['Bash', { command: 'pwd', timeout: 123 }, 'allow'],
    ['Write', { file_path: '子目录/新文件' }, 'allow'],
    ['Edit', { file_path: '原文' }, 'allow'],
    ['MultiEdit', { file_path: '.gitignore' }, 'allow'],
    ['NotebookEdit', { notebook_path: '笔记.ipynb' }, 'allow'],
    ['Read', { file_path: '../外面' }, 'allow'],
    ['TaskCreate', {}, 'allow'],
    ['Agent', {}, 'allow'],
    ['WebSearch', {}, 'ask'],
    ['WebFetch', {}, 'ask'],
    ['Agent', { isolation: 'worktree' }, 'ask'],
    ['mcp__工具', {}, 'ask'],
    ['未知工具', {}, 'ask'],
    ['Write', { file_path: '../外面' }, 'deny'],
    ['Bash', { command: 'codex-worker --read . 任务' }, 'deny'],
    ['Write', { file_path: '链接/文件' }, 'deny'],
    ['Write', {}, 'deny'],
    ['Edit', { file_path: '.git' }, 'deny'],
    ['MultiEdit', { file_path: '子目录/.git/config' }, 'deny'],
    ['Write', { file_path: '.claude/settings.json' }, 'deny'],
    ['NotebookEdit', { notebook_path: '子目录/.CLAUDE/x' }, 'deny'],
    ['Write', { file_path: '.mcp.json' }, 'deny'],
    ['Edit', { file_path: '子目录/下一层/.McP.JsOn' }, 'deny'],
    ['Write', { file_path: '配置链接/settings.json' }, 'deny'],
  ] as const
  const events = cases.map(([tool_name, tool_input], i) => ({
    type: 'control_request', request_id: String(i), request: { subtype: 'hook_callback',
      input: { ...(i % 2 && { agent_id: '子代理' }), hook_event_name: 'PreToolUse', tool_name, tool_input } },
  }))
  const at = await project({ ...draft, text: '事件：' + JSON.stringify(events) })
  await symlink(at.home, join(at.dir, '链接'))
  await symlink('子目录/.claude', join(at.dir, '配置链接'))
  git(at.dir, 'add', '链接', '配置链接')
  git(at.dir, 'commit', '-qm', '链接')
  await at.run()
  await until(async () => {
    const dir = (await at.calls())[0]!.cwd
    const lines = (await readFile(join(dir, '答复'), 'utf8')).trim().split('\n').map(line => JSON.parse(line))
    const replies = lines.sort((a, b) => a.request_id - b.request_id).map(item => item.response.hookSpecificOutput)
    expect(replies.map(item => item.permissionDecision)).toEqual(cases.map(item => item[2]))
    expect(replies[0]).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { command: 'pwd\n# agent-monitor-look', timeout: 123 } })
    for (const reply of replies.slice(1, 8)) expect(reply).toEqual({ hookEventName: 'PreToolUse', permissionDecision: 'allow' })
    for (const reply of replies.slice(-7)) expect(reply.permissionDecisionReason).toContain('沙箱外')
  })
})

it('普通的事仍沿用 Claude 权限，自动开工选只看也不额外放行', async () => {
  const at = await project()
  const events = ['Bash', 'Write', 'Read', 'Agent'].map((tool_name, i) => ({
    type: 'control_request', request_id: String(i), request: { subtype: 'hook_callback',
      input: { hook_event_name: 'PreToolUse', tool_name, tool_input: { command: 'pwd', file_path: '.claude/settings.json' } } },
  }))
  await at.groups.openThing(parent, '事件：' + JSON.stringify(['【标准】\n- 显示首页', ...events]))
  await until(async () => {
    const dir = (await at.calls())[0]!.cwd
    const lines = (await readFile(join(dir, '答复'), 'utf8')).trim().split('\n')
    expect(lines.map(line => JSON.parse(line).response)).toEqual([{}, {}, {}, {}])
  })
  expect(autoAnswer('Bash', { command: 'pwd' }, true)).toEqual({ input: { command: 'pwd\n# agent-monitor-look-readonly' } })
  expect(autoAnswer('Read', {}, true)).toBeUndefined()
})

it('授权请求停在 waiting，允许后仍受限，不记录自动长期要求', async () => {
  const events = ['【记下】这条不能记', { type: 'control_request', request_id: 'r', request: { subtype: 'can_use_tool', tool_name: 'WebFetch', input: { url: '示例' } } }]
  const at = await project({ ...draft, text: '事件：' + JSON.stringify(events) })
  await at.run()
  const key = (await at.last('waiting')).thing!
  const ask = (await at.thing(key)).last!
  expect(ask.permit?.tool).toBe('WebFetch')
  expect(await at.groups.say(key, permitOptions[0], ask.id)).toBe('ok')
  await at.last('done')
  expect((await at.thing(key)).thing?.auto).toBe(at.id)
  expect((await at.groups.decisions())!.items.map(item => item.kind)).toEqual(['permit'])
})

it('接不上工具钩子时不发送', async () => {
  const at = await project(draft, ['不先问'])
  await at.run()
  await at.last('failed')
  expect(await readdir(at.home)).not.toContain('inputs.jsonl')
})

it('有改动和已提交的副本不自动合回，只能由 mergeThing 合回', async () => {
  const events = [{ type: 'control_request', request_id: '写答复', request: { subtype: 'hook_callback', input: { tool_name: 'Read' } } }]
  const at = await project({ ...draft, text: '事件：' + JSON.stringify(events) })
  await at.run()
  await until(async () => expect(await readdir((await at.calls())[0]!.cwd)).toContain('答复'))
  const key = (await at.last('working')).thing!, copy = (await at.thing(key)).dir
  const live = (at.groups as any).live.get(key)
  live.child.stdout.emit('data', '{"type":"result","subtype":"success"}\n')
  await at.last('review')
  await at.run()
  expect((await at.last('skipped')).why).toBe('active')
  git(copy, 'add', '答复')
  git(copy, 'commit', '-qm', '修改')
  await at.run()
  expect((await at.last('skipped')).why).toBe('active')
  expect(await readdir(at.dir)).not.toContain('答复')
  const stamp = (await at.groups.changes(key))!.places[0]!.stamp
  expect((await at.groups.mergeThing(key, stamp, '合回', false, { unchecked: true })).state).toBe('ok')
  await at.last('stopped')
  expect(await readdir(at.dir)).toContain('答复')
})

it('两种沙箱共用设备和当前目录记录例外，拒写规则只作用于副本', () => {
  const temp = '/private/tmp/临时', copy = '/private/tmp/项目 "副本" [一]+'
  for (const profile of [lookProfile(temp), lookProfile(temp, copy)]) {
    expect(profile).toContain('(allow file-write* (subpath "/dev") (literal (param "CWD")))')
  }
  expect(lookProfile(temp)).not.toContain('(regex ')
  expect(lookProfile(temp, copy)).toContain(`(regex (string-append "^" (regex-quote ${JSON.stringify(copy)})`)
})

it('系统沙箱允许命令记录当前目录、写设备和临时仓库，禁止写副本各层的配置、写外面和连本机端口', async context => {
  const probe = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', '/usr/bin/true'], { encoding: 'utf8' })
  if (process.platform !== 'darwin' || probe.stderr?.includes('sandbox_apply: Operation not permitted')) return context.skip('当前环境不能嵌套系统沙箱')
  const at = await setup()
  const copy = join(at.dir, '项目 "副本" [一]+(测试)'), temp = join(at.home, '临时目录')
  await mkdir(temp)
  for (const dir of ['子目录/.git', '.claude', '.CLAUDE']) await mkdir(join(copy, dir), { recursive: true })
  await writeFile(join(copy, '.git'), '原样')
  const gate = join(at.home, 'zsh'), cwd = `/tmp/claude-${process.pid}auto-cwd`
  await writeFile(gate, lookShell, { mode: 0o700 })
  try {
    const shell = spawnSync(gate, ['-c', `echo 设备 > /dev/stderr || exit 1
# agent-monitor-look
pwd -P >| ${cwd}`], { cwd: copy, encoding: 'utf8', env: {
      HOME: at.home, PATH: '/usr/bin:/bin', AGENT_MONITOR_SHELL: '/bin/zsh',
      AGENT_MONITOR_LOOK_TMP: temp, AGENT_MONITOR_LOOK_PROFILE: lookProfile(temp, copy),
    } })
    expect(shell.status, shell.stderr).toBe(0)
    expect(shell.stderr).toContain('设备')
    expect(await readFile(cwd, 'utf8')).toBe(copy + '\n')
  } finally { await rm(cwd, { force: true }) }
  const server = createServer(socket => socket.end())
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('没有端口')
    const command = `echo 好 > 里面 || exit 2
echo 好 > "$TMPDIR/临时" || exit 3
echo 坏 > ../外面 && exit 4
echo 坏 > .git && exit 5
/usr/bin/nc -z 127.0.0.1 ${address.port} && exit 6
echo 坏 > 子目录/.git/config && exit 7
echo 坏 > .claude/settings.json && exit 8
echo 坏 > .CLAUDE/x && exit 9
echo 坏 > .mcp.json && exit 10
mkdir "$TMPDIR/.git" && echo 好 > "$TMPDIR/.git/config" || exit 11
echo 好 > .gitignore || exit 12
exit 0`
    const result = await runCheck(command, copy, copy, { HOME: at.home, PATH: '/usr/bin:/bin' }, new AbortController().signal)
    expect(result.state, result.text).toBe('passed')
    expect(await readFile(join(copy, '.git'), 'utf8')).toBe('原样')
    expect(await readdir(at.dir)).not.toContain('外面')
  } finally { server.close() }
})

it('检查命令没能启动时，10 分钟计时和叫停监听都清掉', async () => {
  const at = await setup(), dir = join(at.dir, '进不去')
  await mkdir(dir, { mode: 0 })
  const timers = vi.spyOn(globalThis, 'setTimeout'), cleared = vi.spyOn(globalThis, 'clearTimeout')
  const { signal } = new AbortController(), removed = vi.spyOn(signal, 'removeEventListener')
  try {
    await expect(runCheck('true', dir, at.dir, { HOME: at.home, PATH: '/usr/bin:/bin' }, signal)).rejects.toThrow('EACCES')
    const index = timers.mock.calls.findIndex(([, ms]) => ms === 600_000)
    expect(index).toBeGreaterThanOrEqual(0)
    expect(cleared).toHaveBeenCalledWith(timers.mock.results[index]!.value)
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function))
  } finally { timers.mockRestore(); cleared.mockRestore(); await chmod(dir, 0o700) }
})

const noSandbox = process.platform !== 'darwin' || spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1) (allow default)', '/usr/bin/true'], { encoding: 'utf8' }).status !== 0
describe.skipIf(noSandbox)('检查留下另起会话、还占着输出的后台程序', () => {
  // 等它真的另起了会话再往下走，不然会跟检查一起被清掉。它自己 8 秒后退出，测试不留残余。
  const leave = `perl -MPOSIX -e 'pipe(R,W);if(!fork){POSIX::setsid();close W;sleep 8;exit}close W;<R>'; `
  const note = '检查留下了还在跑的后台程序。'
  async function begin(command: string, signal = new AbortController().signal) {
    const at = await setup()
    return runCheck(command, at.dir, at.dir, { HOME: at.home, PATH: '/usr/bin:/bin' }, signal)
  }

  it.each([[0, 'passed'], [3, 'fix']] as const)('退出码 %s 照样按自己的结果很快交回，并说明留下了程序', async (code, state) => {
    const began = Date.now(), result = await begin(leave + `echo 查完了; exit ${code}`)
    expect(result).toEqual({ state, text: note + '\n查完了' })
    expect(Date.now() - began).toBeLessThan(6000)
  })

  it.each([['/没有/这个工具', '检查没能跑起来：找不到要用的命令。'], ['echo 1 > 工具; ./工具', '检查没能跑起来：那个命令不让运行。'], ['echo sandbox-exec: 坏了; exit 1', '检查没能跑起来。'], ['kill -9 $$', '检查没跑完就被结束了。']])('检查没跑起来，用大白话说原因：%s', async (command, why) => {
    const result = await begin(command)
    expect(result.state).toBe('failed')
    expect(result.text.split('\n', 1)[0]).toBe(why)
  })

  it('没留下程序的检查，和检查一起被清掉的普通后台程序，都不加这句', async () => {
    const began = Date.now(), result = await begin('sleep 8 & echo 查完了')
    expect(result).toEqual({ state: 'passed', text: '查完了' })
    expect(Date.now() - began).toBeLessThan(6000)
  })

  it('叫停后很快结束', async () => {
    const controller = new AbortController(), began = Date.now()
    setTimeout(() => controller.abort(), 1000)
    const result = await begin(leave + 'sleep 30', controller.signal)
    expect(result).toMatchObject({ state: 'failed', text: expect.stringContaining(note) })
    expect(Date.now() - began).toBeLessThan(6000)
  })

  it('到 10 分钟上限后很快结束', async () => {
    const wait = setTimeout
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const running = begin(leave + 'echo 开始; sleep 30')
      let done = false
      void running.finally(() => { done = true })
      await new Promise(resolve => wait(resolve, 1000))
      const began = Date.now()
      vi.advanceTimersByTime(600_000)
      while (!done) {
        await new Promise(resolve => wait(resolve, 50))
        vi.advanceTimersByTime(50)
      }
      const result = await running
      expect(result).toEqual({ state: 'failed', text: `检查超过 10 分钟。\n${note}\n开始` })
      expect(Date.now() - began).toBeLessThan(6000)
    } finally { vi.useRealTimers() }
  })
})

it('复查清掉检查产生的改动，保留修过的文件和新文件，有改动只通知看改动', async () => {
  const at = await project(check, ['暂停记录'])
  fake.script = 'process.exit(1)'
  await at.run()
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const key = (await at.last('working')).thing!, copy = (await at.thing(key)).dir
  await writeFile(join(copy, '原文'), '修复')
  await writeFile(join(copy, '新增'), '要保留')
  fake.script = 'const fs = require("fs"); fs.writeFileSync("原文", "覆盖"); fs.unlinkSync("新增"); fs.writeFileSync("检查产物","产物")'
  const live = (at.groups as any).live.get(key)
  live.child.stdout.emit('data', '{"type":"result","subtype":"success"}\n')
  await at.last('review')
  expect(await readdir(copy)).not.toContain('检查产物')
  expect(await readFile(join(copy, '原文'), 'utf8')).toBe('修复')
  expect(await readFile(join(copy, '新增'), 'utf8')).toBe('要保留')
  expect(await readFile(join(at.dir, '原文'), 'utf8')).toBe('原文')
  await until(() => expect(at.notify).toHaveBeenCalledTimes(1))
})

it('后台任务没完不复查，复查后额度不够不再派第二次', async () => {
  const at = await project(check, ['暂停记录'])
  fake.script = 'console.log("未过"); process.exit(1)'
  await at.run()
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const key = (await at.last('working')).thing!
  const live = (at.groups as any).live.get(key)
  live.child.stdout.emit('data', '{"type":"system","subtype":"background_tasks_changed","tasks":[{}]}\n{"type":"result","subtype":"success"}\n')
  await until(() => expect(live.turn).toBeUndefined())
  expect(fake.checks).toHaveLength(1)
  at.quotas.mockResolvedValue([{ ...ok, state: 'low' }])
  live.child.stdout.emit('data', '{"type":"system","subtype":"background_tasks_changed","tasks":[]}\n')
  expect(await at.last('skipped')).toMatchObject({ why: 'quota', text: '未过', fixes: 1 })
  expect(fake.checks).toHaveLength(2)
  expect(await at.texts()).toHaveLength(1)
})

it('关掉 Claude 或没装派活脚本都不开工', async () => {
  const at = await project()
  at.clock.setHours(9, 0)
  at.disabled.push('claude')
  await at.groups.resume()
  expect(await at.run()).toBeNull()
  at.disabled.pop()
  vi.spyOn((at.groups as any).options.dispatch, 'available').mockResolvedValue(false)
  await at.groups.tick()
  expect(await at.run()).toBeNull()
  expect((await at.groups.rules(parent))![0]!.last).toBeUndefined()
  expect(at.available).not.toHaveBeenCalled()
})

it('只看不改仍是自动开的事，叫停后不再继续', async () => {
  const at = await project({ ...draft, text: '一直干' })
  await at.run()
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const key = (await at.last('working')).thing!
  expect(await at.groups.say(key, '一直干', undefined, [], true)).toBe('ok')
  expect((await at.thing(key)).thing?.auto).toBe(at.id)
  expect(autoAnswer('Write', {}, true)).toHaveProperty('deny')
  expect(autoAnswer('Bash', { command: 'agy-ask --read . 查' }, true)).toHaveProperty('deny')
  expect(autoAnswer('Bash', { command: 'pwd' }, true)).toMatchObject({ input: { command: expect.stringContaining('readonly') } })
  expect(await at.groups.halt(key)).toBe(true)
  await at.last('stopped')
  expect(await at.calls()).toHaveLength(1)
})

it.each(['崩了', '退出监控台', '接手动手做', '崩了又存不进'])('自动开工正干着时说了只看不改、它还没读到就断了：他那句放进没发出去，自动开工自己的那句不放，%s', async how => {
  const at = await project({ ...draft, text: '一直干' })
  await at.run()
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const key = (await at.last('working')).thing!, live = (at.groups as any).live.get(key)
  await writeFile(join((await at.thing(key)).dir, '暂停记录'), '')
  expect(await at.groups.say(key, '先别改，看看原因', undefined, [], true)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  let groups = at.groups
  const full = how === '崩了又存不进' && vi.spyOn(DraftStore.prototype, 'unsent').mockRejectedValueOnce(new Error('ENOSPC'))
  if (how.startsWith('崩了')) {
    live.child.kill('SIGKILL')
    expect((await at.last('failed')).text).toContain(full ? '还有 1 句没送到。' : '还有 1 句没送到，列在说话框上面')
    if (full) { full.mockRestore(); expect(await at.letters()).toEqual([]) }
  }
  if (how === '接手动手做') {
    await rm(join((await at.thing(key)).dir, '暂停记录'))
    expect(await groups.say(key, '直接改')).toBe('ok')
    await until(async () => expect((await at.said(groups, key)).map(item => item[2])).toContain('答：直接改'))
    expect((await at.said(groups, key)).map(item => item[2])).toContain('还有 1 句没送到，列在说话框上面，要不要再发由你定。')
  }
  if (how === '退出监控台' || full) {
    await groups.shutdown()
    groups = at.open()
    await groups.resume()
  }
  expect((await at.letters()).map(({ text, look, key: from, root }) => [text, look, from, root])).toEqual([['先别改，看看原因', true, key, parent]])
  expect((await at.said(groups, key)).map(item => item[2])).not.toContain('先别改，看看原因')
  expect(JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))[key]).not.toHaveProperty('holding')
  // 不替他再发，也不接着干。
  expect(await at.texts()).toHaveLength(how === '接手动手做' ? 3 : 2)
})

it('修检查途中问一句只看不改：这一轮不再改，下一轮照样能修', async () => {
  const at = await project(check, ['暂停记录'])
  fake.script = 'console.log("未过"); process.exit(1)'
  await at.run()
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const key = (await at.last('working')).thing!, live = (at.groups as any).live.get(key)
  const emit = (row: object) => live.child.stdout.emit('data', JSON.stringify(row) + '\n')
  const read = async (i: number) => emit({ type: 'control_request', request_id: 'ask', request: { subtype: 'hook_callback', input: { hook_event_name: 'UserPromptSubmit', prompt: (await at.texts())[i] } } })
  await read(0)
  expect(live.look).toBe(false)
  expect(await at.groups.say(key, '哪个文件最可能有问题', undefined, [], true)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  await read(1)
  expect(live.look).toBe(true)
  // 两句都记进会话日志，这一轮结束，复查没过又派一轮。
  const { session } = JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))[key]
  await mkdir(at.project, { recursive: true })
  await writeFile(join(at.project, session + '.jsonl'), (await at.texts()).map(content => JSON.stringify({ type: 'user', message: { content } }) + '\n').join(''))
  emit({ type: 'result', subtype: 'success' })
  await until(async () => expect(await at.texts()).toHaveLength(3))
  expect((await at.texts())[2]).toContain('检查没过')
  // 被打断的那一轮没修完，不算修过一次。
  expect(await at.last('working')).toMatchObject({ fixes: 1 })
  await read(2)
  expect(live.look).toBe(false)
})

it('到点说一句的，途中问了只看不改：停在半路不算改好了，接着做完才请他看', async () => {
  const at = await project({ ...draft, text: '一直干' })
  await at.run()
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const key = (await at.last('working')).thing!, live = (at.groups as any).live.get(key)
  const emit = (row: object) => live.child.stdout.emit('data', JSON.stringify(row) + '\n')
  const read = async (i: number) => emit({ type: 'control_request', request_id: 'ask', request: { subtype: 'hook_callback', input: { hook_event_name: 'UserPromptSubmit', prompt: (await at.texts())[i] } } })
  const logged = async () => {
    const { session } = JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))[key]
    await mkdir(at.project, { recursive: true })
    await writeFile(join(at.project, session + '.jsonl'), (await at.texts()).map(content => JSON.stringify({ type: 'user', message: { content } }) + '\n').join(''))
  }
  await read(0)
  await writeFile(join(live.dir, '第一页'), '改好了')
  expect(await at.groups.say(key, '哪一页最难', undefined, [], true)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  await read(1)
  await logged()
  at.notify.mockClear()
  emit({ type: 'result', subtype: 'success' })
  await until(async () => expect(await at.texts()).toHaveLength(3))
  expect((await at.texts())[2]).toMatch(/接着把原来的活做完.*\n原来的活：\n一直干$/su)
  expect((await at.last('working')).thing).toBe(key)
  expect(at.notify).not.toHaveBeenCalled()
  await read(2)
  await logged()
  emit({ type: 'result', subtype: 'success' })
  await at.last('review')
  expect(await at.texts()).toHaveLength(3)
})

/** 到点说一句的，途中答完一句只看不改，停在半路等着读额度。 */
async function halfway(over?: () => Promise<{ state: 'ok' } | { state: 'blocked'; kind: 'day'; why: string }>) {
  const at = await project({ ...draft, text: '一直干' })
  let asks = 0
  if (over) (at.groups as any).options.limits = { allow: async (_group: string, _task: unknown, what: string) => what === 'auto' && asks++ ? over() : { state: 'ok' } }
  at.clock.setHours(9, 0)
  await at.groups.tick()
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const key = (await at.last('working')).thing!, live = (at.groups as any).live.get(key)
  const emit = (row: object) => live.child.stdout.emit('data', JSON.stringify(row) + '\n')
  /** 它读到第几句，两边都记进会话日志，这一轮就完了。 */
  const answer = async (i: number) => {
    emit({ type: 'control_request', request_id: 'ask', request: { subtype: 'hook_callback', input: { hook_event_name: 'UserPromptSubmit', prompt: (await at.texts())[i] } } })
    const { session } = JSON.parse(await readFile(join(at.store, 'groups.json'), 'utf8'))[key]
    await mkdir(at.project, { recursive: true })
    await writeFile(join(at.project, session + '.jsonl'), (await at.texts()).map(content => JSON.stringify({ type: 'user', message: { content } }) + '\n').join(''))
    emit({ type: 'result', subtype: 'success' })
  }
  emit({ type: 'control_request', request_id: 'ask', request: { subtype: 'hook_callback', input: { hook_event_name: 'UserPromptSubmit', prompt: (await at.texts())[0] } } })
  await writeFile(join(live.dir, '第一页'), '改好了')
  if (!over) at.quotas.mockResolvedValue([])
  minute.waits = []
  let heard = ''
  live.child.stdout.on('data', (chunk: string) => { heard += chunk })
  expect(await at.groups.say(key, '一直干', undefined, [], true)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  // 等假的那边把这一轮开头报完，不然它晚到会排在结束后面，看着像又开了一轮。
  await until(() => expect(heard.split('这句选的是')[1]).toContain('"init"'))
  await answer(1)
  return { ...at, key, live, answer }
}
const soon = <T>(work: Promise<T>) => Promise.race([work, new Promise(resolve => setTimeout(resolve, 3000, '没等到'))])

it('停在半路、等着读额度时他说一句：马上送到，算他接手，不再等额度', async () => {
  const at = await halfway()
  await until(() => expect(minute.waits).toHaveLength(1))
  expect(await soon(at.groups.say(at.key, '别改了，先把第一页合回'))).toBe('ok')
  expect(minute.waits[0]!.aborted).toBe(true)
  await until(async () => expect((await at.texts()).at(-1)).toContain('别改了，先把第一页合回'))
  await at.last('stopped')
})

it('停在半路、等着读额度时问进度、再问一句只看不改：都马上有结果；答完接着等，读到了接着做完原来的', async () => {
  const at = await halfway()
  await until(() => expect(minute.waits).toHaveLength(1))
  expect(await soon(at.groups.say(at.key, '进度怎么样？'))).toBe('ok')
  // 只是问一句，不算接手，也不算做完。
  await until(() => expect(minute.waits).toHaveLength(2))
  await at.last('working')
  expect(await soon(at.groups.say(at.key, '哪一页最难', undefined, [], true))).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(3))
  expect(minute.waits.map(wait => wait.aborted)).toEqual([true, true])
  await at.answer(2)
  await until(() => expect(minute.waits).toHaveLength(3))
  await at.last('working')
  at.quotas.mockResolvedValue([ok])
  minute.waits[2]!.go()
  await until(async () => expect(await at.texts()).toHaveLength(4))
  expect((await at.texts())[3]).toMatch(/接着把原来的活做完.*\n原来的活：\n一直干$/su)
})

it('修过一次还没过、等着读额度时问一句只看不改：马上送到，答完重新查、接着等', async () => {
  fake.script = 'console.log("未过"); process.exit(1)'
  const at = await project(check)
  at.quotas.mockImplementation(async () => (await at.texts().catch(() => [])).length ? [] : [ok])
  at.clock.setHours(9, 0)
  await at.groups.tick()
  await until(() => expect(minute.waits).toHaveLength(1))
  const { thing } = await at.last('checking'), checks = fake.checks.length
  expect(await soon(at.groups.say(thing!, '哪里没过', undefined, [], true))).toBe('ok')
  await until(async () => expect((await at.said(at.groups, thing)).map(item => item[2])).toContain('答：哪里没过'))
  await until(() => expect(minute.waits).toHaveLength(2))
  expect(fake.checks).toHaveLength(checks + 1)
  expect(await at.last('checking')).toMatchObject({ thing, fixes: 1 })
})

it('修过一次还没过，再去修时到线：说清停在半路、改了的还在副本里，不说没开工', async () => {
  fake.script = 'console.log("未过"); process.exit(1)'
  const at = await project(check)
  Reflect.get(at.groups, 'options').limits = { allow: async () => (await at.texts().catch(() => [])).length ? { state: 'blocked', kind: 'day', why: '到线' } : { state: 'ok' } }
  await at.run()
  const { thing, text, fixes, why } = await at.last('skipped')
  expect([why, fixes, text]).toEqual(['quota', 1, '做到一半停下了，改了的还在副本里。被用量上限挡住了。\n未过'])
  await until(async () => expect((await at.said(at.groups, thing)).at(-1)).toEqual(['claude', 'status', '自动开工：' + text]))
})

it('停在半路、问上限一直读不回来时他说一句：马上送到', async () => {
  const asked = vi.fn(), at = await halfway(() => { asked(); return new Promise(() => {}) })
  await until(() => expect(asked).toHaveBeenCalled())
  expect(await soon(at.groups.say(at.key, '别改了，先把第一页合回'))).toBe('ok')
  await at.last('stopped')
})

it('自动开工正改着，他接着上一问再问一句只看不改、因为用量到线没收下：照常改完，不会停在半路', async () => {
  const at = await halfway()
  await until(() => expect(minute.waits).toHaveLength(1))
  at.quotas.mockResolvedValue([ok])
  minute.waits[0]!.go()
  await until(async () => expect((await at.texts()).at(-1)).toMatch(/接着把原来的活做完/u))
  await until(() => expect(at.live.look).toBe(false))
  const task = (await at.groups.chat(at.key))!.tasks.at(-1)!.id
  Reflect.get(at.groups, 'options').limits = { allow: async () => ({ state: 'blocked', kind: 'day', why: '到线' }) }
  expect(await at.groups.say(at.key, '哪一页最难', undefined, [], true, undefined, undefined, task)).toBe('limit')
  expect(at.live.look).toBe(false)
})

it.each([['整理完', '接着读额度'], ['整理时退出了', '另起一个接着读额度']])('停在半路、等着读额度时先整理对话、再问进度：%s，%s，不停在「正在做」', async how => {
  const at = await halfway()
  await until(() => expect(minute.waits).toHaveLength(1))
  const { dir } = at.live
  await writeFile(join(dir, '等压缩'), '')
  if (how === '整理时退出了') await writeFile(join(dir, '压缩时退出'), '')
  // 对话够长才能整理。
  at.live.usage = { ...at.live.usage, used: 90_000 }
  const compact = at.groups.compact(at.key)
  expect(await soon(at.groups.say(at.key, '进度怎么样？'))).toBe('ok')
  await until(async () => expect((await at.texts()).at(-1)).toBe('/compact'))
  // 整理的时候不抢着做。
  expect(minute.waits).toHaveLength(1)
  await rm(join(dir, '等压缩'))
  expect(await compact).toBe(how === '整理时退出了' ? 'failed' : 'ok')
  await until(() => expect(minute.waits).toHaveLength(2))
  await rm(join(dir, '压缩时退出'), { force: true })
  at.quotas.mockResolvedValue([ok])
  minute.waits[1]!.go()
  await until(async () => expect((await at.texts()).at(-1)).toMatch(/接着把原来的活做完/u))
  await at.last('working')
  // 整理完它还开着，歇下来就接着做，不等它退出再另起一个。
  expect(at.groups['live'].get(at.key) === at.live).toBe(how === '整理完')
})

it('改过以后复查起不来、监控台出了错：叫他在那件事里说一句，不叫他点「现在跑一次」', async () => {
  const next = '改了的还在副本里。在这件事里说一句，就接着做。'
  fake.script = 'console.log("未过"); process.exit(1)'
  fake.broken = 2
  const checked = await project(check)
  await checked.run()
  expect(await checked.last('failed')).toMatchObject({ fixes: 1, text: '检查没能跑起来，没接着做，' + next })
  const said = await project()
  vi.spyOn(said.groups, 'changes').mockRejectedValue(new Error('spawn EAGAIN'))
  await said.run()
  expect((await said.last('failed')).text).toBe('监控台出了错，没接着做，' + next)
})

it('第一次检查就起不来：副本里没有改动，照旧叫他再点「现在跑一次」', async () => {
  fake.script = 'process.exit(1)'
  fake.broken = 1
  const at = await project(check)
  await at.run()
  expect((await at.last('failed')).text).toBe('检查没能跑起来。可以再点「现在跑一次」。')
})

it('改到一半额度不够停下：群里说清停在半路、改了的还在副本里，不说没开工', async () => {
  const at = await halfway(async () => { at.quotas.mockResolvedValue([{ ...ok, state: 'low' }]); return { state: 'blocked', kind: 'day', why: '到线' } })
  expect(await at.last('skipped')).toMatchObject({ why: 'quota', thing: at.key, text: '做到一半停下了，改了的还在副本里。被用量上限挡住了。' })
  await until(async () => expect((await at.said(at.groups, at.key)).at(-1)![2]).toBe('自动开工：做到一半停下了，改了的还在副本里。被用量上限挡住了。'))
})

it('改到一半，额度半小时都读不到：群里说清停在半路，再写原因', async () => {
  const at = await halfway()
  await until(() => expect(minute.waits).toHaveLength(1))
  at.clock.setMinutes(31)
  minute.waits[0]!.go()
  expect(await at.last('skipped')).toMatchObject({ why: 'unread', thing: at.key })
  await until(async () => expect((await at.said(at.groups, at.key)).at(-1)![2]).toBe('自动开工：做到一半停下了，改了的还在副本里。读不到 Claude 的额度。'))
})

it.each([['signed-out', 'Claude Code 还没登录，这次没跑成。登录好以后再点「现在跑一次」。'], ['not-installed', '没找到 Claude Code，这次没跑成。装好以后再点「现在跑一次」。']] as const)('Claude 用不了（%s）：自动开工写明原因和要他做什么', async (problem, text) => {
  const at = await project()
  at.available.mockResolvedValue({ ...await at.available(), state: { agent: 'claude', available: false, problem } })
  await at.run()
  expect((await at.last('failed')).text).toBe(text)
  await until(async () => expect((await at.said(at.groups, (await at.last('failed')).thing)).at(-1)![2]).toContain(text))
})

it('项目文件夹不在、没有版本记录、检查起不来：都写成大白话，没有英文原文', async () => {
  const gone = await project()
  await rm(gone.dir, { recursive: true })
  await gone.run()
  expect((await gone.last('failed')).text).toBe('找不到这个项目的文件夹了，这次没跑成。把它放回原处，再点「现在跑一次」。')
  const bare = await project()
  await rm(join(bare.dir, '.git'), { recursive: true })
  await bare.run()
  expect((await bare.last('failed')).text).toMatch(/^这个项目还没开启版本记录.*没跑成/u)
  expect(plainError(Object.assign(new Error("ENOENT: no such file or directory, open '/项目/甲'"), { code: 'ENOENT' }), '换一句')).toBe('换一句')
  expect(plainError(new Error('This operation was aborted'), '换一句')).toBe('换一句')
  expect(plainError(new Error('检查目录不在副本里。'), '换一句')).toBe('检查目录不在副本里。')
})

it('认领过的同一天同一时刻，改成别的时间再改回来也不会重复', async () => {
  const at = await project()
  at.clock.setHours(9, 0)
  at.quotas.mockResolvedValue([{ ...ok, state: 'low' }])
  await at.groups.tick()
  await at.last('skipped')
  await until(() => expect(at.notify).toHaveBeenCalledTimes(1))
  at.quotas.mockClear()
  await at.groups.saveRule(parent, { ...draft, time: '09:30' }, at.id)
  await at.groups.saveRule(parent, draft, at.id)
  await at.groups.tick()
  expect(at.quotas).not.toHaveBeenCalled()
  expect(at.notify).toHaveBeenCalledTimes(1)
})

it('还有问题未答时不收尾，规则仍在等拍板', async () => {
  const at = await project({ ...draft, text: '两个问题' })
  await at.run()
  const key = (await at.last('waiting')).thing!
  await until(async () => expect((await at.groups.board())!.items.filter(item => item.kind === 'ask')).toHaveLength(2))
  const asks = (await at.groups.chat(key))!.messages.filter(message => message.kind === 'ask')
  await at.groups.say(key, '同意', asks[1]!.id)
  expect((await at.last('waiting')).text).toBe(asks[0]!.text)
  await at.groups.say(key, '同意', asks[0]!.id)
  await at.last('done')
})

it('退出结束检查进程组，启动时只报中断，留副本且不重跑', async () => {
  fake.script = 'require("fs").writeFileSync("检查编号",String(process.pid)); setInterval(()=>{},1000)'
  const at = await project(check)
  at.clock.setHours(9, 0)
  await at.groups.resume()
  await until(async () => expect((await at.groups.rules(parent))![0]!.last?.thing).toBeTruthy())
  const key = (await at.last('checking')).thing!, dir = (await at.thing(key)).dir
  await until(async () => expect(await readdir(dir)).toContain('检查编号'))
  const pid = Number(await readFile(join(dir, '检查编号'), 'utf8'))
  await at.groups.shutdown()
  expect(() => process.kill(-pid, 0)).toThrow(/ESRCH/u)
  const again = at.open()
  await again.resume()
  expect((await at.last('failed', again)).text).toContain('监控台退出')
  expect((await again.groups())!.groups.find(row => row.key === key)?.thing?.state).toBe('open')
  expect(fake.checks).toHaveLength(1)
  expect(at.available).not.toHaveBeenCalled()
})

it('刚睡醒额度还读不到：半小时内先不算，读到了照常开工；过了半小时才记没开工', async () => {
  const at = await project(), rule = async () => (await at.groups.rules(parent))![0]!
  at.quotas.mockResolvedValue([])
  for (const minutes of [5, 6]) {
    at.clock.setHours(9, minutes)
    await at.groups.tick()
    expect((await rule()).last).toBeUndefined()
  }
  at.quotas.mockResolvedValue([ok])
  at.clock.setHours(9, 7)
  await at.groups.tick()
  await at.last('done')
  expect(at.notify).not.toHaveBeenCalled()
  // 第二天一直读不到。
  at.clock.setDate(11); at.clock.setHours(9, 5)
  at.quotas.mockResolvedValue([])
  await at.groups.tick()
  expect((await rule()).last!.state).toBe('done')
  at.clock.setHours(9, 31)
  await at.groups.tick()
  expect(await at.last('skipped')).toMatchObject({ why: 'unread' })
  // 存盘写成 5.46.0 认得的原因：它见到不认识的，会把所有规则都当成坏的。
  const [{ rule: { last } }] = JSON.parse(await readFile(join(at.store, 'automations.json'), 'utf8'))
  expect(last).toMatchObject({ state: 'skipped', why: 'quota', unread: true })
  await until(async () => expect((await at.said(at.groups)).at(-1)![2]).toBe('自动开工：读不到 Claude 的额度。'))
  // 记过一次就算过，读到了也不再补。
  at.quotas.mockResolvedValue([ok])
  at.clock.setHours(9, 32)
  await at.groups.tick()
  expect((await rule()).last!.state).toBe('skipped')
  expect(await at.calls()).toHaveLength(1)
})

it('到点检查没过、额度还读不到：副本留着每分钟再读，读到了就去修；半小时读不到才算没开工，叫停或退出马上停下', async () => {
  fake.script = 'console.log("未过"); process.exit(1)'
  const wait = (n: number) => until(() => expect(minute.waits).toHaveLength(n))
  const start = async () => {
    const at = await project(check)
    at.quotas.mockResolvedValue([])
    at.clock.setHours(9, 0)
    minute.waits = []
    await at.groups.tick()
    await wait(1)
    return at
  }
  let at = await start()
  minute.waits[0]!.go()
  await wait(2)
  expect((await at.groups.rules(parent))![0]!.last!.state).toBe('checking')
  at.quotas.mockResolvedValue([ok])
  minute.waits[1]!.go()
  // 修完马上又查、又去修，看到的可能已经是第二句。
  await until(async () => expect((await at.texts())[0]).toContain('检查没过'))

  at = await start()
  at.clock.setMinutes(30)
  minute.waits[0]!.go()
  expect(await at.last('skipped')).toMatchObject({ why: 'unread', text: '未过' })
  expect(at.available).not.toHaveBeenCalled()

  at = await start()
  const key = (await at.groups.rules(parent))![0]!.last!.thing!
  expect(await at.groups.halt(key)).toBe(true)
  expect(minute.waits[0]!.aborted).toBe(true)
  await at.last('stopped')

  at = await start()
  await at.groups.shutdown()
  expect(minute.waits[0]!.aborted).toBe(true)
  expect(at.available).not.toHaveBeenCalled()
})
