import { mkdirSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { setup } from './setup.ts'
import { Book, excerpt, thread } from '../../../src/main/rooms/store.ts'
import { agyApproval, approval, codexApproval, readOnlyCommand } from '../../../src/main/rooms/approval.ts'
import { prompt } from '../../../src/main/rooms/content.ts'

test('用户在接口里都叫 me，提示里叫用户；改派和留言不带编号', async () => {
  const { rooms, key, thread, send, read, done, wait, sent } = await setup()
  await send('第一条', { id: '一' })
  expect((await rooms.list()).rooms[0]!.latest?.who).toBe('me')
  await send('第二条', { reply: '一' })
  expect((await read()).entries[1]).toMatchObject({ reply: { who: 'me' } })
  expect((await rooms.find(key, thread, '第一条'))[0]!.who).toBe('me')
  await send('@甲 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  expect(sent()[0].text).toContain('引用用户（一）：第一条')
  expect(sent()[0].text.split('第一条')).toHaveLength(2)
  await rooms.answer(key, rooms.waiting()[0]!.id, '好')
  await done()
  const [item] = await rooms.items(key)
  await rooms.setItem(key, item!.id, { owner: '乙' })
  await done()
  expect(sent().at(-1).text).toContain([item!.id, '做事', 'need', '乙'].join(' | '))
  await rooms.comment(key, item!.id, { id: crypto.randomUUID(), text: '记得测试' })
  await done()
  expect((await rooms.items(key))[0]!.comments[0]!.who).toBe('me')
  const posts = (await read()).entries.flatMap(e => e.type === 'post' ? [e.text] : [])
  expect(posts.slice(-2)).toEqual(['@乙 请接着做「做事」\n说明', '@乙 关于「做事」：记得测试'])
})

test('只附最近三十条未完成事项，字数预算包括清单', async () => {
  const { draft, dir, store } = await setup()
  const t = thread(1)
  const book = Book.create(store, { ...draft, key: '测试', dir, threads: [t] })
  for (let i = 0; i < 33; i++) {
    book.data.items.push({ id: '事项' + i, title: '标题', owner: '甲', state: i === 31 ? 'done' : i === 32 ? 'dropped' : 'work',
      detail: '', at: i, comments: [], thread: t.id })
  }
  book.add(t.id, { type: 'post', text: '字'.repeat(8000), at: 1, id: '消息' })
  const text = await prompt(book, { id: '请求', thread: t.id, member: '甲', retries: 0, through: 1, phone: false }, book.seat(t.id, '甲'))
  expect(text.match(/事项\d+ /g)).toHaveLength(30)
  expect(text).not.toMatch(/事项(?:0|31|32) /)
  expect(text.length).toBeLessThanOrEqual(24000)
  expect(text).toContain('事项30 | 标题 | work | 甲')
})

test('桌面新消息撤销同岗位提问，沿用会话，不动其他岗位的提问', async () => {
  const { send, read, turns, rooms, key, wait, sent } = await setup()
  await send('@甲 @乙 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(2))
  const old = rooms.waiting().find(a => a.member === '甲')!
  await send('@甲 改主意了')
  await wait(async () => expect((await turns()).at(-1)!.state).toBe('done'))
  expect((await read()).asks).toMatchObject([{ member: '乙' }])
  expect(await rooms.answer(key, old.id, '好')).toBe(false)
  expect((await turns())[0]!.state).toBe('done')
  const claude = sent().filter(r => r.agent === 'claude')
  expect(claude[1]).toMatchObject({ session: claude[0].session, line: '用户：@甲 改主意了' })
})

test('主群在前，首句去点名自动命名十四字，手动命名优先', async () => {
  const { rooms, key, thread, send, restart } = await setup()
  const a = await rooms.newThread(key), b = await rooms.newThread(key), c = await rooms.newThread(key)
  await rooms.renameThread(key, b!, '手写')
  await rooms.renameThread(key, c!, '新话题')
  await restart()
  await send('@甲 你好🚢甲乙丙丁戊己庚辛壬癸终不显示', { thread: a })
  await send('另一句', { thread: a })
  await send('不自动命名', { thread: b })
  await send('也不自动命名', { thread: c })
  const topics = (await rooms.list()).rooms[0]!.threads
  expect(topics.map(t => t.id)).toEqual([thread, a, b, c])
  expect(topics.map(t => t.title)).toEqual(['主群', '你好🚢甲乙丙丁戊己庚辛壬癸终', '手写', '新话题'])
})

test('关掉话题先停下里面的活，重开还关着，再说话就回来，主群关不掉', async () => {
  const { rooms, key, thread, send, restart, wait, read } = await setup()
  const id = (await rooms.newThread(key))!
  await send('@乙 等插话', { thread: id })
  await wait(async () => expect((await rooms.list()).rooms[0]!.threads[1]!.working).toBe(1))
  expect(await rooms.closeThread(key, thread, true, true)).toBe(false)
  expect(await rooms.closeThread(key, id, true, false)).toBe('busy')
  expect((await rooms.list()).rooms[0]!.threads[1]!.working).toBe(1)
  expect(await rooms.closeThread(key, id, true, true)).toBe(true)
  expect((await rooms.list()).rooms[0]!.threads[1]).toMatchObject({ closed: true, working: 0, unread: false })
  await restart()
  expect((await rooms.list()).rooms[0]!.threads[1]).toMatchObject({ closed: true })
  expect((await rooms.read(key, id))!.entries).toHaveLength(2)
  expect(await rooms.closeThread(key, id, false, false)).toBe(true)
  expect((await rooms.list()).rooms[0]!.threads[1]).not.toHaveProperty('closed')
  await rooms.closeThread(key, id, true, false)
  await send('@乙 接着说', { thread: id })
  expect((await rooms.list()).rooms[0]!.threads[1]).not.toHaveProperty('closed')
  expect((await read()).entries).toHaveLength(0)
})

test.each(['甲', '乙', '丙'])('%s 步骤、文字块之间留空行，同一块增量连续，提问可解析', async member => {
  const { send, wait, rooms, turns } = await setup()
  await send('@' + member + ' 分块')
  await wait(() => expect(rooms.waiting()).toMatchObject([{ text: '确认吗' }]))
  expect((await turns())[0]!.text).toBe('第一句\n\n第二句\n\n第三句')
})

test.each(['甲', '乙', '丙'])('%s 故障只显示简短原因，登录错误正文留空', async member => {
  const { send, done, turns } = await setup()
  await send('@' + member + ' 故障')
  await done()
  expect((await turns())[0]).toMatchObject({ problem: 'other', text: '读取失败' + '字'.repeat(296) })
  await send('@' + member + ' 登录故障')
  await done()
  expect((await turns())[1]).toMatchObject({ problem: 'login', text: '' })
})

test.each(['甲', '乙', '丙'])('%s 统一审批文案，命令内换行和不可见字符不能冒充字段', async member => {
  const { send, rooms, wait } = await setup()
  await send('@' + member + ' 危险字符')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  expect(rooms.waiting()[0]).toMatchObject({ text: '想运行一条命令，允许这一次吗？', detail: '命令：\n    执行\\u{202E}\n    文件：假文件' })
})

test('编辑审批区分原文和改动', async () => {
  const { send, rooms, wait } = await setup()
  await send('@甲 改正文')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  expect(rooms.waiting()[0]).toMatchObject({ text: '想改一个文件，允许这一次吗？', detail: '文件：文件名\n原来的内容：之前\n改成：以后' })
})

test('项目的配置、密钥和指向敏感位置的链接均须单独允许', async () => {
  const { send, rooms, key, wait, dir, done } = await setup({ access: 'edits' })
  mkdirSync(join(dir, '.claude'))
  symlinkSync(join(dir, '.claude'), join(dir, '内部链接'))
  for (const path of ['.git/config', 'x/.claude/a', '.codex/a', '.gemini/a', '.agents/a', '.env', 'x/.env.local', '内部链接/新文件']) {
    await send('@甲 要写入 ' + path)
    await wait(() => expect(rooms.waiting()).toHaveLength(1))
    const [ask] = rooms.waiting()
    expect(ask!.text).toBe('想写入一个文件，允许这一次吗？')
    expect(ask!.detail).toContain('文件：' + path)
    await rooms.answer(key, ask!.id, ask!.options[1]!)
    await done()
  }
})

test('Codex 不授予跨操作的目录或写权限；恢复及每轮强制只读', async () => {
  const { send, done, trace, turns, restart } = await setup({ access: 'all' })
  for (const kind of ['整目录', '旧字段', '新字段']) {
    await send('@乙 扩权' + kind)
    await done()
    expect((await turns()).at(-1)!.text).toBe('已拒绝')
    if (kind === '整目录') await restart()
  }
  const packets = trace().map(r => r.packet).filter(Boolean)
  expect(packets.filter(p => p.result?.permissions).map(p => p.result.permissions)).toEqual([{}, {}])
  for (const method of ['thread/start', 'thread/resume']) {
    expect(packets.find(p => p.method === method).params).toMatchObject({
      sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user',
      developerInstructions: '你在一个群里和别的岗位一起做事。这里没有下属代理可用，规则里要求委派给代理的写入、检查和操作，都由你自己直接完成；需要别人时在结论里用 @名字。',
    })
  }
  for (const start of packets.filter(p => p.method === 'turn/start')) {
    expect(start.params).toMatchObject({ sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request', approvalsReviewer: 'user' })
  }
})
test.each(['拒绝只读', '拒绝禁网', '拒绝按需审批'])('Codex %s时不发任务', async model => {
  const { send, done, options, sent, turns } = await setup()
  options.defaults = async () => ({ model })
  await send('@乙 测试')
  await done()
  expect(sent()).toHaveLength(0)
  expect((await turns())[0]!.state).toBe('failed')
})

test.each(['跨会话审批', '跨回合审批'])('Codex %s 在全放行时也明确拒绝', async kind => {
  const { rooms, send, wait, trace, done, turns } = await setup({ access: 'all' })
  await send('@乙 ' + kind)
  await done()
  await wait(() => expect(trace().find(r => r.packet?.id === '空闲')?.packet.result).toEqual({ decision: 'decline' }))
  expect((await turns())[0]!.text).toBe('已拒绝')
  expect(rooms.waiting()).toEqual([])
})

test('审批去掉杂项和重复的说明，外来的字段名不能冒充监控台', () => {
  const rawInput = { CommandLine: 'echo 你好', description: 'echo 你好', NotificationTimeoutSeconds: 5, WaitMsBeforeAsync: 100, toolSummary: '概要', toolAction: '运行',
    工作目录: '假的', 原因: '假的', 陌生: '有用' }
  const tool = { kind: 'execute', rawInput, title: rawInput.CommandLine }
  const wanted = '命令：echo 你好\n"工作目录"：假的\n"原因"：假的\n"陌生"：有用'
  expect(agyApproval(tool, []).detail).toBe(wanted)
  expect(agyApproval({ ...tool, title: 'echo 你好！' }, []).detail).toBe(wanted + '\n说明：echo 你好！')
  expect(approval('Bash', { command: 'pwd', description: 'pwd', 工具: '冒充' }).detail).toBe('命令：pwd\n"工具"：冒充')
  expect(approval('未知', {}).detail).toBe('工具：未知')
  expect(approval('Bash', { command: 'pwd', dangerouslyDisableSandbox: true }).readOnly).toBe(false)
  expect(agyApproval({ kind: 'execute', rawInput: { command: 'pwd', CommandLine: '写文件' } }, []).readOnly).toBe(false)
  expect(agyApproval({ kind: 'edit', rawInput: { CommandLine: 'pwd' } }, []).readOnly).toBe(false)
  expect(codexApproval('command', [], { cwd: '/项目', reason: '核对', permissions: { network: true }, networkApprovalContext: '地址' }).detail)
    .toBe('工作目录：/项目\n原因：核对\n申请权限：{"network":true}\n网络访问：地址')
  expect(codexApproval('edit', [{ path: '原处', kind: { type: 'update', move_path: '新处' } },
    { path: '旧文件', kind: { type: 'delete' } }], { reason: '整理' }).detail)
    .toBe('文件：原处\n移动到：新处\n文件：旧文件\n操作：删除\n原因：整理')
})

test('只放行清单里的单条只读命令，命令拼接、重定向和写文件的选项照问', () => {
  for (const command of ['ls -la', 'cat "文 件"', 'pwd', 'head -n 5 a', 'tail -20 a', 'wc -l a']) {
    expect(readOnlyCommand(command), command).toBe(true)
  }
  for (const command of ['git status --short', 'git status -sb', 'git diff --cached', 'git log -1 --oneline', 'git add a', 'rm a', 'cat a; pwd', 'ls &', 'ls | wc', 'pwd >a', 'cat <a', 'ls `pwd`', 'cat $A', 'ls\npwd', 'pwd\r',
    'git diff --output=a', 'git log --output a', 'git diff --out=a', "git diff '--output=a'", 'git diff --ext-diff', 'git log --open-files-in-pager',
    'cat /etc/hosts', 'cat ~/.ssh/id', 'cat ../a', 'cat "/etc/hosts"', 'git log --format=%s >x', 'ls *(e:touch:)', 'git log -o a']) expect(readOnlyCommand(command), command).toBe(false)
})

test.each(['甲', '乙', '丙'])('%s 在先问和自动改文件两档直接放行单条只读命令，其余照问', async member => {
  const { rooms, send, wait, turns, key, done } = await setup()
  for (const access of ['ask', 'edits'] as const) {
    await rooms.update(key, { access })
    await send('@' + member + ' 单条命令 cat 文件')
    await done()
    expect((await turns()).at(-1)?.text).toBe('已允许')
    await send('@' + member + ' 单条命令 git diff --output=文件')
    await wait(() => expect(rooms.waiting()).toMatchObject([{ detail: '命令：git diff --output=文件' }]))
    const [ask] = rooms.waiting()
    await rooms.answer(key, ask!.id, ask!.options[1]!)
    await done()
    expect((await turns()).at(-1)?.text).toBe('已拒绝')
  }
})

test.each(['甲', '丙'])('%s 停下以后，没等到结果的步骤不再写着在做', async member => {
  const { rooms, send, wait, turns, key, thread } = await setup()
  await send('@' + member + ' 单条命令 git diff --output=文件')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const [turn] = await turns()
  const row = (rooms as unknown as { rooms: Map<string, { book: { rows: Map<string, { steps?: Record<string, object> }> } }> }).rooms.get(key)!.book.rows.get(turn!.id)!
  row.steps = { 没回来: { at: 1, kind: 'command', text: '跑测试', state: 'running' } }
  await rooms.stop(key, thread)
  expect((await rooms.steps(key, turn!.id)).map(step => step.state)).toEqual(['unknown'])
})

test('岗位说出来的密码不直接显示，存的和交给下一位的仍是原文，用户自己的话不改', async () => {
  const { rooms, send, done, turns, key, thread, sent } = await setup()
  await send('@甲 失败')
  await done()
  const [turn] = await turns()
  const row = (rooms as unknown as { rooms: Map<string, { book: { rows: Map<string, { entry: { text: string }; steps?: Record<string, object> }> } }> }).rooms.get(key)!.book.rows.get(turn!.id)!
  row.entry.text = '旧密码是 abc12345'
  row.steps = { 一: { at: 1, kind: 'command', text: 'curl -H "Authorization: Bearer abcdef1234567890"', state: 'ok' } }
  const page = await rooms.read(key, thread)
  expect(page?.entries.at(-1)).toMatchObject({ text: '旧密码是 [已隐藏]' })
  expect((await rooms.steps(key, turn!.id))[0]!.text).not.toContain('abcdef')
  expect(await rooms.find(key, thread, 'abc12345')).toEqual([])
  await send('@丙 旧密码是 abc12345')
  await done()
  expect((await rooms.read(key, thread))?.entries.findLast(e => e.type === 'post')).toMatchObject({ text: '@丙 旧密码是 abc12345' })
  expect(sent().at(-1)!.text).toContain('甲：旧密码是 abc12345')
})

test('选项照原样显示和回答，写着岗位名也不会叫起别人', async () => {
  const { rooms, send, wait, turns, key, done } = await setup()
  await send('@甲 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const [ask] = rooms.waiting()
  expect(await rooms.answer(key, ask!.id, '**加粗** 交给 @丙')).toBe(true)
  await done()
  expect((await turns()).filter(t => t.member === '丙')).toEqual([])
})

test('群清单按最近说话排，摘要里不带加粗、标题和列表的记号', async () => {
  const { rooms, key, send, dir } = await setup()
  const other = await rooms.create({ name: '后建的群', members: (await rooms.list()).rooms[0]!.members, dir, reply: { mode: 'mentions' }, access: 'ask', phone: false })
  expect((await rooms.list()).rooms.map(r => r.name)[0]).toBe('后建的群')
  await send('**好了。** `首页` 改完')
  const list = (await rooms.list()).rooms
  expect(other.state).toBe('ok')
  expect(list[0]!.key).toBe(key)
  expect(list[0]!.latest?.text).toBe('好了。 首页 改完')
  expect(excerpt('## 结论\n- 第一条\n2 * 3 = 6')).toBe('结论\n第一条\n2 * 3 = 6')
})

test.each(['cat a > b', 'git status && git push', 'cat a | sh', 'git diff --output=定稿.txt', '/usr/bin/find . -name 草稿.txt -delete', 'git status --short',
  '第一行\n说明：查看\n原因：下载\n它的说明：读文件'])('没有说明的命令不替它概括，正文不能冒充说明，%s', command => {
  const expected = { kind: 'command', scope: 'once' }
  expect(approval('Bash', { command }).permit).toEqual(expected)
  expect(agyApproval({ kind: 'execute', rawInput: { CommandLine: command } }, []).permit).toEqual(expected)
  expect(codexApproval('command', [], { command }).permit).toEqual(expected)
})

test('整轮同时要联网和读取文件时，两项都写进正文', () => {
  const permissions = { network: { enabled: true }, fileSystem: { entries: [{ access: 'read', path: '/项目' }] } }
  const ask = codexApproval('permissions', [], { permissions })
  expect(ask.text).toContain('联网、读取文件')
  expect(ask.permit).toEqual({ kind: 'permissions', scope: 'turn' })
})

test('三家助手都只取独立的说明，多行原样保留，额外权限另标', () => {
  const note = '查看 a\n第二行影响范围', command = 'cat a > b'
  const expected = { kind: 'command', scope: 'once', note }
  expect(approval('Bash', { command, description: note }).permit).toEqual(expected)
  expect(approval('Bash', { command }, note).permit).toEqual(expected)
  expect(agyApproval({ kind: 'execute', rawInput: { command }, title: note }, []).permit).toEqual(expected)
  expect(codexApproval('command', [], { command, reason: note, networkApprovalContext: '地址' }).permit).toEqual({ ...expected, extra: true })
  expect(approval('Write', { content: '命令：假命令' }).permit).toEqual({ kind: 'edit', scope: 'once' })
})
