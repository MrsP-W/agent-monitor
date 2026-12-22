import { execFileSync, spawnSync } from 'node:child_process'
import { mkdir, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { lateGrace, runCheck } from '../../src/main/automations.ts'
import { autoAnswer, lookProfile, lookShell } from '../../src/main/look-only.ts'
import { maxCheckText, maxRules, permitOptions, type AutoDraft, type AutoResult } from '../../src/shared/dispatch.ts'
import { setup, until } from './groups-fixture.ts'

// 套了沙箱的测试环境不能再起系统沙箱。只替换检查进程，保留真实管道、退出信号和 Git 工作树。
const fake = vi.hoisted(() => ({ checks: [] as string[], script: '' }))
vi.mock('node:child_process', async importOriginal => {
  const real = await importOriginal<typeof import('node:child_process')>()
  return { ...real, spawn(file: string, args: string[], options: object) {
    if (file === '/usr/bin/sandbox-exec' && fake.script) {
      fake.checks.push(args.at(-1)!)
      return real.spawn(process.execPath, ['-e', fake.script], options)
    }
    return real.spawn(file, args, options)
  } }
})

beforeEach(() => {
  vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null')
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  fake.checks = []
  fake.script = ''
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
  expect((await at.last('skipped')).why).toBe('quota')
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
  fake.script = 'console.log("x".repeat(5000) + "\\x1b[31m失败\\x1b[0m"); process.exit(1)'
  const at = await project(check)
  at.quotas.mockResolvedValue([])
  await at.run()
  const result = await at.last('skipped')
  expect(result.why).toBe('quota')
  expect(result.text).toMatch(/^x+失败$/u)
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
  expect((await at.groups.mergeThing(key, stamp, '合回')).state).toBe('ok')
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

it('认领过的同一天同一时刻，改成别的时间再改回来也不会重复', async () => {
  const at = await project()
  at.clock.setHours(9, 0)
  at.quotas.mockResolvedValue([])
  await at.groups.tick()
  await at.last('skipped')
  await until(() => expect(at.notify).toHaveBeenCalledTimes(1))
  await at.groups.saveRule(parent, { ...draft, time: '09:30' }, at.id)
  await at.groups.saveRule(parent, draft, at.id)
  await at.groups.tick()
  expect(at.quotas).toHaveBeenCalledTimes(1)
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
