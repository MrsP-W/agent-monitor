import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { checkProcesses, runCheck } from '../../../src/main/rooms/project-check.ts'
import { Book } from '../../../src/main/rooms/store.ts'
import { setup } from './setup.ts'

async function project(run?: string, access: 'all' | 'edits' | 'ask' = 'all') {
  const h = await setup({ access })
  execFileSync('/usr/bin/git', ['init', '--template=', '-q'], { cwd: h.dir, env: { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  const file = (name: string) => join(h.dir, name)
  const write = (name: string, content: string) => writeFileSync(file(name), content)
  write('.gitignore', '记录\n')
  if (run) write('项目命令.json', JSON.stringify({ version: 1, check: { run, say: '验证结果' } }))
  const finished = h.options.finished = vi.fn()
  const result = async () => {
    await h.done()
    const turns = await h.turns()
    expect(turns.filter(t => t.check)).toHaveLength(1)
    return turns.find(t => t.check)!
  }
  const ask = async () => {
    await h.wait(() => expect(h.rooms.waiting()).toHaveLength(1))
    return h.rooms.waiting()[0]!
  }
  const answer = async (option = 0) => {
    const a = await ask()
    expect(await h.rooms.answer(h.key, a.id, a.options[option]!)).toBe(true)
  }
  return { ...h, file, write, finished, result, ask, answer }
}

test('核对通过才提醒一次，核对生成的文件和岗位改动一并退回', async () => {
  const cmd = 'test -z "$MONITOR_TEST_SECRET" && echo 好 > 产物'
  const h = await project(cmd)
  vi.stubEnv('MONITOR_TEST_SECRET', '不可继承')
  onTestFinished(() => vi.unstubAllEnvs())
  h.write('package.json', '{')
  await h.send('@甲 实际改动')
  const t = await h.result()
  expect(t.check).toMatchObject({ state: 'passed', command: cmd, ms: expect.any(Number) })
  expect(h.finished).toHaveBeenCalledExactlyOnceWith(h.key, h.draft.name, '甲', 'done', h.thread, expect.stringContaining('核对通过'))
  expect((await h.rooms.list()).rooms[0]!.latest?.text).toContain('核对通过')
  expect((await h.rooms.changedFiles(h.key, t.id))?.sort()).toEqual(['产物', '正文'])
  const plan = await h.rooms.previewUndo(h.key, t.id)
  expect(await h.rooms.undo(h.key, t.id, plan.token!)).toMatchObject({ count: 2 })
  expect(existsSync(h.file('产物')) || existsSync(h.file('正文'))).toBe(false)
})

test.each([true, false])('最后动手的甲收到失败输出，修好=%s，最多两轮，只留一个结果和清单', async fixed => {
  const h = await project((fixed ? 'grep -q 修复 正文 && exit 0; ' : '') + 'echo 内容不对; exit 1')
  await h.send('@甲 实际改动再请乙')
  const t = await h.result()
  expect(t.check?.state).toBe(fixed ? 'passed' : 'failed')
  expect((await h.turns()).filter(t => t.changes)).toHaveLength(1)
  expect(h.sent().slice(2).map(p => p.agent)).toEqual(fixed ? ['claude'] : ['claude', 'claude'])
  expect(h.sent()[2].text).toMatch(/内容不对/u)
  expect(h.sent()[2].text).toContain('不懂代码')
  expect(h.finished).toHaveBeenCalledTimes(1)
  expect(h.finished.mock.calls[0]![5]).toContain(fixed ? '核对通过' : '核对没通过')
  expect((await h.rooms.list()).rooms[0]!.latest?.text).toContain(fixed ? '核对通过' : '核对没通过')
  if (!fixed) expect(t.check?.output).toContain('内容不对')
})

test.each([
  ['no_such_room_check_tool', '找不到'],
  [`echo "Cannot find module 'xyz'" >&2; exit 1`, '依赖'],
  [undefined, '没有能自动跑的检查'],
])('跑不起来不交回岗位，原因包含 %s %s', async (cmd, why) => {
  const h = await project(cmd)
  await h.send('@甲 实际改动')
  expect((await h.result()).check).toMatchObject({ state: 'skipped', reason: expect.stringContaining(why) })
  expect(h.sent()).toHaveLength(1)
  expect(h.finished.mock.calls[0]![5]).toContain('没核对')
})

test('非仓库交代原因', async () => {
  const h = await setup({ access: 'all' })
  await h.send('@甲 实际改动')
  await h.done()
  expect((await h.turns())[0]?.check).toMatchObject({ state: 'skipped', reason: expect.stringContaining('没有独立') })
})

test.each(['项目命令.json', 'package.json'])('%s 写坏了不猜', async name => {
  const h = await project()
  h.write('package.json', JSON.stringify({ scripts: { check: 'touch 不应执行' } }))
  h.write(name, '{')
  await h.send('@甲 实际改动')
  expect((await h.result()).check?.reason).toContain(name)
  expect(existsSync(h.file('不应执行'))).toBe(false)
})

test('只回答或准许写入却没改文件，通知照旧', async () => {
  const h = await project('touch 不应执行')
  for (const text of ['@甲 你好', '@甲 要写入 文件']) {
    await h.send(text)
    await h.done()
    expect((await h.turns()).at(-1)?.check).toBeUndefined()
    expect(h.finished.mock.calls.at(-1)).toEqual([h.key, h.draft.name, '甲', 'done', h.thread])
  }
  expect(existsSync(h.file('不应执行'))).toBe(false)
})

test('同意后重开仍记得，脚本变了重新问，拒绝也记住，审批时改命令不能执行', async () => {
  const h = await project(undefined, 'edits')
  const script = (check: string) => h.write('package.json', JSON.stringify({ packageManager: 'npm@11.0.0', scripts: { check, test: 'exit 1' } }))
  script("touch 运行过\n: '\n命令：伪装\n说明：假的\n'")
  await h.send('@甲 实际改动')
  const ask = await h.ask()
  expect(ask.permit).toEqual({ kind: 'check', scope: 'unchanged' })
  expect(ask.text).toContain('命令不变，以后就按这次的选择办')
  expect(ask.detail).toContain('命令：伪装')
  expect(ask.detail).toMatch(/npm run check[\s\S]*touch 运行过/u)
  expect(ask.options[1]).toBe('不核对')
  expect(existsSync(h.file('运行过'))).toBe(false)
  await h.answer()
  expect((await h.result()).check?.state).toBe('passed')
  expect(existsSync(h.file('运行过'))).toBe(true)
  await h.restart()
  await h.send('@甲 实际改动')
  await h.done()
  script('touch 第二次')
  await h.send('@甲 实际改动')
  expect((await h.ask()).detail).toContain('第二次')
  script('touch 第三次')
  await h.answer()
  expect((await h.ask()).detail).toContain('第三次')
  await h.answer(1)
  await h.done()
  await h.send('@甲 实际改动')
  await h.done()
  expect((await h.turns()).map(t => t.check?.state)).toEqual(['passed', 'passed', 'skipped', 'skipped'])
  expect(existsSync(h.file('第三次'))).toBe(false)
})

test('手机即使在都不用问的群也要电脑确认，修复保留逐次批准', async () => {
  const h = await project('grep -q 修复 正文')
  await h.send('@甲 实际改动', { origin: 'phone', askFirst: true })
  await h.answer()
  const ask = await h.ask()
  expect(ask.detail).toContain('grep')
  expect(await h.rooms.answer(h.key, ask.id, ask.options[0]!, 'phone')).toBe(false)
  await h.answer()
  expect((await h.ask()).detail).toContain('正文')
  await h.answer()
  expect((await h.ask()).options[1]).toBe('不核对')
  await h.answer()
  expect((await h.result()).check?.state).toBe('passed')
})

test('输出只留末尾，存盘前遮密钥，交回也看不到', async () => {
  const h = await project('sh 输出')
  h.write('输出', 'yes 开头 | head -20000; echo "OPENAI_API_KEY=xyz123456789"; echo 末尾; exit 1')
  await h.send('@甲 实际改动')
  const t = await h.result()
  expect(t.check?.output?.length).toBeLessThanOrEqual(4096)
  expect(t.check?.output).toContain('末尾')
  expect(JSON.stringify(h.sent())).not.toContain('xyz123456789')
  for (const name of ['room.json', 'messages.jsonl']) expect(readFileSync(join(h.store, h.key, name), 'utf8')).not.toContain('xyz123456789')
})

test.each(['新话', '停下', '退出', '超时', '另一群'])('正在核对时%s，整组进程收掉，等待写入的群能接着做', async mode => {
  // 故意让文件空一会儿，覆盖文件已经出现、进程号还没写好的情况。
  const h = await project('sleep 50 & { sleep 0.1; echo $!; } > 子进程; wait')
  if (mode === '超时') {
    const timer = globalThis.setTimeout
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn, ms, ...args) => timer(fn, ms === 600000 ? 800 : ms, ...args)) as typeof timer)
    onTestFinished(() => vi.restoreAllMocks())
  }
  await h.send('@甲 实际改动')
  // 重定向会先建空文件。读到完整一行再取进程号，避免把空串当成 0，查到测试自己的进程组。
  const pid = await vi.waitFor(() => {
    const line = readFileSync(h.file('子进程'), 'utf8')
    expect(line).toMatch(/^[1-9]\d*\n$/u)
    return Number(line)
  }, { timeout: 6000, interval: 20 })
  expect(process.kill(pid, 0)).toBe(true)
  const t = (await h.turns())[0]!
  expect(t.check?.state).toBe('running')
  expect(h.finished).not.toHaveBeenCalled()
  if (mode === '另一群') {
    const other = await h.rooms.create({ ...h.draft, name: '另一群' })
    if (other.state !== 'ok') throw Error(other.state)
    const thread = (await h.rooms.list()).rooms.find(r => r.key === other.key)!.threads[0]!.id
    await h.send('@乙 要写入 文件', { key: other.key, thread })
    const last = async () => (await h.rooms.read(other.key, thread))?.entries.at(-1)
    await h.wait(async () => expect(await last()).toHaveProperty('projectWait'))
    await h.rooms.stop(h.key, h.thread)
    await h.wait(async () => expect(await last()).toMatchObject({ state: 'done' }))
  } else if (mode === '新话') await h.send('@甲 你好')
  else if (mode === '停下') expect(await h.rooms.stop(h.key, h.thread, t.id)).toBe(true)
  else if (mode === '退出') await h.restart()
  const result = await h.result()
  expect(result.check?.state).toBe('skipped')
  if (mode === '退出') {
    expect(result.check).toMatchObject({ reason: '监控台中途退出', ms: expect.any(Number) })
    await h.restart()
    expect((await h.result()).check).toEqual(result.check)
    expect(h.finished).toHaveBeenCalledTimes(1)
  }
  if (mode === '超时') expect(result.check?.reason).toContain('10 分钟')
  expect(h.sent().filter(p => p.agent === 'claude')).toHaveLength(mode === '新话' ? 2 : 1)
  await h.wait(() => expect(() => process.kill(pid, 0)).toThrow(/ESRCH/u))
})

test('交回修复后用户停下，保留已失败的检查和清单，不再跑', async () => {
  const h = await project('echo 发现问题; exit 1', 'ask')
  await h.send('@甲 实际改动')
  await h.answer()
  await h.answer()
  expect((await h.ask()).detail).toContain('正文')
  await h.rooms.stop(h.key, h.thread)
  const t = await h.result()
  expect(t.check).toMatchObject({ state: 'failed', output: '发现问题' })
  expect(t.changes?.count).toBe(1)
  expect(h.sent()).toHaveLength(2)
  expect(h.finished).toHaveBeenCalledTimes(1)
})

test.each(['test', 'typecheck'])('没有更优先的脚本时执行 %s', async name => {
  const h = await project()
  h.write('package.json', JSON.stringify({ scripts: { typecheck: 'touch typecheck', ...name === 'test' && { test: 'touch test' } } }))
  await h.send('@甲 实际改动')
  expect((await h.result()).check?.state).toBe('passed')
  expect(existsSync(h.file(name))).toBe(true)
  expect(existsSync(h.file(name === 'test' ? 'typecheck' : 'test'))).toBe(false)
})

test('项目命令文件存在但没写检查，不执行包里的命令', async () => {
  const h = await project()
  h.write('项目命令.json', '{"version":1}')
  h.write('package.json', '{"scripts":{"check":"touch 不应执行"}}')
  await h.send('@甲 实际改动')
  expect((await h.result()).check?.reason).toBe('没有能自动跑的检查')
  expect(existsSync(h.file('不应执行'))).toBe(false)
})

test.each(['等拍板', '等额度', '出错', '停下'])('已经改过文件但%s，不跑检查', async mode => {
  const h = await project('touch 不应运行')
  await h.send('@甲 实际改动后' + mode)
  await h.wait(() => expect(existsSync(h.file('正文'))).toBe(true))
  const state = { 等拍板: 'waiting', 等额度: 'limited', 出错: 'failed', 停下: 'running' }[mode]
  await h.wait(async () => expect((await h.turns())[0]?.state).toBe(state))
  if (mode !== '出错') await h.rooms.stop(h.key, h.thread)
  await h.done()
  expect((await h.turns())[0]?.check).toBeUndefined()
  expect(existsSync(h.file('不应运行'))).toBe(false)
  expect(h.finished).toHaveBeenCalledTimes(mode === '出错' ? 1 : 0)
})

test('群已同意过同一命令，手机来的活仍在电脑等许可，发新话撤回许可', async () => {
  const h = await project('echo 跑 >> 次数', 'edits')
  await h.send('@甲 实际改动')
  await h.answer()
  await h.done()
  await h.send('@甲 实际改动', { origin: 'phone' })
  const ask = await h.ask()
  expect(ask.options[0]).toBe('允许这一次')
  await h.send('@乙 你好')
  expect(await h.rooms.answer(h.key, ask.id, ask.options[0]!)).toBe(false)
  await h.done()
  expect(readFileSync(h.file('次数'), 'utf8')).toBe('跑\n')
  expect((await h.turns())[1]?.check?.state).toBe('skipped')
})

test('同一件活一个岗位被停下，另一个随后收工也不核对或报完成', async () => {
  const h = await project('touch 不应执行', 'ask')
  await h.send('@甲 @乙 实际改动')
  await h.wait(() => expect(h.rooms.waiting()).toHaveLength(2))
  const first = h.rooms.waiting()[0]!
  await h.rooms.stop(h.key, h.thread, first.turn)
  await h.answer()
  await h.wait(async () => expect((await h.turns()).some(t => t.text === '做完了')).toBe(true))
  await h.wait(async () => expect((await h.turns()).some(t => t.changes || t.check?.command)).toBe(true))
  expect(h.rooms.waiting()).toHaveLength(0)
  expect(h.finished).not.toHaveBeenCalled()
  expect(existsSync(h.file('不应执行'))).toBe(false)
})

test('没指定包管理器时认项目锁文件，实际调用对应程序', async () => {
  const h = await project()
  h.write('package.json', '{"scripts":{"test":"exit 1"}}')
  h.write('pnpm-lock.yaml', '')
  writeFileSync(h.file('pnpm'), '#!/bin/sh\necho "$@" > 收到的参数\n', { mode: 0o755 })
  h.options.checkPath = () => h.dir + ':/usr/bin:/bin'
  await h.send('@甲 实际改动')
  expect((await h.result()).check?.state).toBe('passed')
  expect(readFileSync(h.file('收到的参数'), 'utf8')).toBe('run test\n')
})

test('自己写错的引用路径和业务上的找不到，仍算检查没通过', async () => {
  for (const line of ["Cannot find module './甲'", '404: not found', 'permission denied for guest']) {
    const { result } = runCheck(tmpdir(), tmpdir(), process.env.PATH, { run: `echo "${line}"; exit 1`, detail: '', digest: '' })
    expect((await result).state).toBe('failed')
  }
})

test('命令参数里的标记不能认领无关程序，只清理环境变量匹配的进程及其后代', () => {
  const commands = [
    '  11 1 周五 08:00:00 查看器 MONITOR_CHECK=本次', '12 11 周五 08:00:01 子程序',
    '  21 1 周五 08:00:00 检查程序', '22 21 周五 08:00:01 子程序', '23 22 周五 08:00:02 孙程序',
    '31 1 周五 08:00:00 同名前缀', '41 1 周五 08:00:00 进程号复用', '51 1 周五 08:00:00 改了父进程',
  ].join('\n')
  const list = [
    '11 1 周五 08:00:00 查看器 MONITOR_CHECK=本次 HOME=/项目',
    '21 1 周五 08:00:00 检查程序 HOME=/项目 MONITOR_CHECK=本次 LANG=中文',
    '31 1 周五 08:00:00 同名前缀 MONITOR_CHECK=本次以外',
    '41 1 周五 07:59:59 进程号复用 MONITOR_CHECK=本次',
    '51 9 周五 08:00:00 改了父进程 MONITOR_CHECK=本次',
  ].join('\n')
  expect([...checkProcesses(list, commands, '本次')]).toEqual([21, 22, 23])
  expect(checkProcesses(list, '', '本次').size).toBe(0)
})

test('检查留下自成一组的后台程序时，照样出结果，不一直占着项目', async () => {
  const run = `node -e "require('child_process').spawn('sleep', ['20'], { detached: true, stdio: 'inherit' }).unref()"`
  const { result } = runCheck(tmpdir(), tmpdir(), process.env.PATH, { run, detail: '', digest: '' })
  expect(await result).toMatchObject({ state: 'passed', ms: expect.toSatisfy((ms: number) => ms < 10_000) })
}, 15_000)

// 清理靠 macOS 的 ps 带出环境变量，Linux 的 ps 不认这个参数。
test.runIf(process.platform === 'darwin')('检查留下的后台程序，出结果前就关掉，不会再改项目文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), '核对-'))
  writeFileSync(join(dir, '后台.cjs'), "const fs = require('fs'); setInterval(() => { fs.writeFileSync('写一半', '旧内容'); fs.renameSync('写一半', '生成的') }, 50)")
  writeFileSync(join(dir, '检查.cjs'), "require('child_process').spawn(process.execPath, ['后台.cjs'], { detached: true, stdio: 'ignore' }).unref(); const wait = setInterval(() => { if (require('fs').existsSync('生成的')) clearInterval(wait) }, 20)")
  try {
    const { result } = runCheck(dir, dir, process.env.PATH, { run: 'node 检查.cjs', detail: '', digest: '' })
    expect((await result).state).toBe('passed')
    expect(readFileSync(join(dir, '生成的'), 'utf8')).toBe('旧内容')
    writeFileSync(join(dir, '生成的'), '下一件事改的')
    await new Promise(done => setTimeout(done, 400))
    expect(readFileSync(join(dir, '生成的'), 'utf8')).toBe('下一件事改的')
  } finally { rmSync(dir, { recursive: true }) }
}, 15_000)

test('文件已经退回，群登记失败仍按实际数量回报，再保存只补一条退回记录', async () => {
  const h = await project()
  await h.send('@甲 实际改动')
  const turn = await h.result()
  const plan = await h.rooms.previewUndo(h.key, turn.id)
  const save = vi.spyOn(Book.prototype, 'save').mockRejectedValueOnce(new Error('群登记写不进去'))
  try {
    expect(await h.rooms.undo(h.key, turn.id, plan.token!)).toMatchObject({ count: 1 })
  } finally { save.mockRestore() }
  expect(existsSync(h.file('正文'))).toBe(false)
  await h.send('再存一次')
  await h.restart()
  expect((await h.turns()).filter(t => t.projectNotice === 'rollback')).toHaveLength(1)
})

test('同意核对已登记，启动前再次写盘失败，回报已受理和没核对，不执行命令', async () => {
  const h = await project('touch 不应执行', 'edits')
  await h.send('@甲 实际改动')
  const ask = await h.ask()
  await h.read()
  const original = Book.prototype.save
  const save = vi.spyOn(Book.prototype, 'save').mockImplementationOnce(original).mockRejectedValueOnce(new Error('群登记写不进去'))
  try {
    expect(await h.rooms.answer(h.key, ask.id, ask.options[0]!)).toBe(true)
  } finally { save.mockRestore() }
  expect((await h.result()).check?.state).toBe('skipped')
  expect(existsSync(h.file('不应执行'))).toBe(false)
})

test.each(['手机任务', '只读岗位'])('%s 选不核对只管这次，重开再做仍会问', async source => {
  const h = await project('echo 核对', 'edits')
  if (source === '只读岗位') {
    const members = h.draft.members.map(m => m.name === '甲' ? { ...m, readOnly: true as const } : m)
    expect(await h.rooms.update(h.key, { members })).toHaveProperty('state', 'ok')
  }
  for (let i = 0; i < 2; i++) {
    await h.send('@甲 实际改动', source === '手机任务' ? { origin: 'phone' } : {})
    if (source === '只读岗位') await h.answer()
    const ask = await h.ask()
    expect(ask.permit).toEqual({ kind: 'check', scope: 'once' })
    expect(ask.options).toEqual(['允许这一次', '不核对'])
    await h.answer(1)
    await h.done()
    expect((await h.turns()).at(-1)?.check).toMatchObject({ state: 'skipped', reason: '你选了不核对' })
    await h.restart()
  }
})
