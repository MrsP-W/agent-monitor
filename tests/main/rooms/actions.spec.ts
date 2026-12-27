import { symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { setup } from './setup.ts'

test.each(['甲', '乙', '丙'])('%s 三档权限、热更新、手机降档和禁止手机答复', async member => {
  const { rooms, key, dir, send, done, turns, read, wait } = await setup()
  const request = async (text: string, phone = false) => {
    await send('@' + member + ' ' + text, phone ? { origin: 'phone' } : {})
    await wait(async () => expect((await read()).asks).toHaveLength(1))
    const ask = rooms.waiting()[0]!
    expect(ask).toMatchObject({ key, name: '测试机密群', kind: 'permit', member })
    expect(ask.text).toBe(text.startsWith('要写入') ? '想写入一个文件，允许这一次吗？' : '想运行一条命令，允许这一次吗？')
    expect(ask.detail).toContain(text.startsWith('要写入') ? '要写入的内容' : '执行这条命令')
    return ask
  }
  const answer = async (text: string, allow: boolean, phone = false) => {
    const ask = await request(text, phone)
    expect(await rooms.answer(key, ask.id, ask.options[0]!, 'phone')).toBe(false)
    expect(await rooms.answer(key, ask.id, ask.options[allow ? 0 : 1]!)).toBe(true)
    await done()
    expect((await turns()).at(-1)!.text).toBe(allow ? '已允许' : '已拒绝')
  }
  const auto = async (text: string, phone = false) => {
    await send('@' + member + ' ' + text, phone ? { origin: 'phone' } : {})
    await done()
    expect((await turns()).at(-1)!.text).toBe('已允许')
  }
  await answer('要命令', false)
  await answer('要写入 新文件', true)
  await rooms.update(key, { access: 'edits' })
  await auto('要写入 新目录/新文件')
  await answer('要写入 ../外部', false)
  symlinkSync(join(dir, '..'), join(dir, '外链'))
  await answer('要写入 外链/新文件', false)
  symlinkSync(join(dir, '..', '尚不存在'), join(dir, '悬空链接'))
  await answer('要写入 悬空链接', false)
  await request('要命令')
  await rooms.update(key, { access: 'all' })
  await done()
  await auto('要命令')
  await auto('要写入 ../外部')
  await auto('要写入 新文件', true)
  await answer('要命令', false, true)
  await rooms.update(key, { access: 'ask' })
  await answer('要命令', true)
  if (member === '乙') expect(await rooms.steps(key, (await turns())[0]!.id)).toMatchObject([{ kind: 'command', text: '执行这条命令' }])
  await rooms.update(key, { phone: false })
  expect(await send('@' + member + ' 要命令', { origin: 'phone' })).toEqual({ state: 'changed' })
})

test('回答先送，等回答期间排队的消息仍单独送一次', async () => {
  const { rooms, key, send, wait, sent, done } = await setup()
  await send('@丙 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await send('@丙 另一个请求', { origin: 'phone' })
  expect(rooms.waiting()[0]!.kind).toBe('question')
  expect(sent()).toHaveLength(1)
  await rooms.answer(key, rooms.waiting()[0]!.id, '同意了')
  await done()
  expect(sent().map(p => p.line)).toEqual(['用户：@丙 记事项', '用户：同意了', '用户：@丙 另一个请求'])
  expect(sent()[1].text).not.toContain('另一个请求')
  await send('@丙 最后')
  await done()
  expect(sent()[3].text).not.toContain('同意了')
})

test('手机插话后正在做的段也降档', async () => {
  const { send, rooms, key, done, wait, sent } = await setup({ access: 'all' })
  await send('@乙 等插话')
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@乙 要命令', { origin: 'phone' })
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  const ask = rooms.waiting()[0]!
  await rooms.answer(key, ask.id, ask.options[1]!)
  await done()
})

test('额度时间跨重启，定时只在原会话续做一次', async () => {
  const { dir, send, wait, done, turns, restart, sent } = await setup()
  const until = Date.now() + 1400
  writeFileSync(join(dir, '额度'), JSON.stringify({ until, count: 1 }))
  await send('@甲 额度')
  await wait(async () => expect((await turns())[0]).toMatchObject({ state: 'limited', resumeAt: until }))
  await restart()
  expect((await turns())[0]!.state).toBe('limited')
  await done()
  expect(sent()).toHaveLength(2)
  expect(sent()[1]).toMatchObject({ text: '继续刚才没做完的', session: sent()[0].session })
  expect((await turns())[0]!.state).toBe('done')
})
test('额度用完最多自动续五次，无恢复时间不续', async () => {
  const { dir, send, done, turns, sent } = await setup()
  writeFileSync(join(dir, '额度'), JSON.stringify({ count: 9 }))
  await send('@甲 额度')
  await done()
  expect(sent()).toHaveLength(6)
  expect((await turns())[0]).toMatchObject({ state: 'failed', problem: 'quota', text: '' })
  await send('@甲 无时间')
  await done()
  expect(sent()).toHaveLength(7)
  expect((await turns())[1]).toMatchObject({ state: 'failed', problem: 'quota', text: '' })
})

test('用户和岗位点名 Gemini 都须先问且可改，结果自动交还', async () => {
  const { rooms, key, queries, read, restart, send, sent, wait, done, turns } = await setup()
  await send('绝不外传的群聊')
  await send('@查 请查价格')
  expect(queries).toEqual([])
  expect(rooms.waiting()[0]).toMatchObject({ kind: 'research', text: '请查价格' })
  await rooms.answer(key, rooms.waiting()[0]!.id, '请查价格')
  await done()
  const expected = { action: 'ask', question: '请查价格', deep: false, level: '高', minutes: 5 }
  expect(queries).toEqual([expected])
  await send('@甲 派调研')
  await wait(async () => expect((await read()).asks).toMatchObject([{ kind: 'research', text: '这个产品多少钱？' }]))
  expect(queries).toHaveLength(1)
  await restart()
  const ask = rooms.waiting()[0]!
  expect(await rooms.answer(key, ask.id, '只查标价', 'phone')).toBe(false)
  expect(await rooms.answer(key, ask.id, '只查标价')).toBe(true)
  await done()
  expect(queries).toEqual([expected, { ...expected, question: '只查标价' }])
  expect(sent().at(-1).text).toContain('结果为十元')
  expect((await turns()).at(-1)!.member).toBe('甲')
  await send('@甲 派调研')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.answer(key, rooms.waiting()[0]!.id, '')
  await done()
  expect(queries).toHaveLength(2)
  await send('@查 失败')
  await rooms.answer(key, rooms.waiting()[0]!.id, '失败')
  await done()
  expect((await turns()).at(-1)).toMatchObject({ state: 'failed', text: '调研未完成，缺少权限。' })
})

test('事项、提问、回答、换负责人和评论，格式错则原样留下', async () => {
  const { rooms, key, thread, read, turns, send, sent, done, restart, wait } = await setup()
  await send('@甲 记事项')
  await wait(async () => expect((await read()).asks).toMatchObject([{ kind: 'question', text: '要做吗', options: ['好', '不用'] }]))
  const first = (await turns())[0]!
  expect(first).toMatchObject({ text: '已记', state: 'waiting' })
  await restart()
  const [item] = await rooms.items(key)
  expect(item).toMatchObject({ title: '做事', state: 'need', owner: 'me', thread, source: first.id })
  await rooms.answer(key, rooms.waiting()[0]!.id, '好')
  await done()
  expect(sent()[1]).toMatchObject({ session: sent()[0].session, line: '用户：好' })
  await send('@甲 改事项 ' + item!.id)
  await done()
  expect((await rooms.items(key))[0]!.state).toBe('done')
  await rooms.newThread(key)
  await rooms.setItem(key, item!.id, { owner: '乙' })
  await done()
  expect(sent().at(-1).agent).toBe('codex')
  await rooms.comment(key, item!.id, { id: crypto.randomUUID(), text: '快看这里' })
  await done()
  expect(sent().at(-1).text).toContain('快看这里')
  expect((await turns()).at(-1)!.member).toBe('乙')
  await send('@甲 坏块')
  await done()
  expect((await turns()).at(-1)!.text).toBe('```提问\n{"bad":0}\n```')
})


test.each(['@乙 额度', '@丙 额度思考', '@丙 额度计划'])('%s 收下以后用完额度只续做', async text => {
  const { dir, send, done, sent, turns } = await setup()
  writeFileSync(join(dir, '额度'), JSON.stringify({ count: 1 }))
  await send(text)
  await done()
  expect(sent()).toHaveLength(2)
  expect(sent()[1]).toMatchObject({ session: sent()[0].session, text: '继续刚才没做完的' })
  expect((await turns())[0]!.state).toBe('done')
})

test('额度读数补足恢复时间，都停下会撤销定时', async () => {
  const { options, send, rooms, key, thread, turns, wait, restart, sent } = await setup()
  const resetsAt = Date.now() + 1000
  options.quotas = async () => [{ agent: 'claude', state: 'out', window: '5h', left: 0, resetsAt }]
  await send('@甲 无时间')
  await wait(async () => expect((await turns())[0]).toMatchObject({ state: 'limited', resumeAt: resetsAt }))
  await rooms.stop(key, thread)
  await restart()
  expect((await turns())[0]!.state).toBe('stopped')
  expect(sent()).toHaveLength(1)
})

test('事项里的点名不算用户直接点名，不能把事项说明带给 Gemini', async () => {
  const { rooms, key, send, queries, done, wait } = await setup()
  await send('@甲 记事项')
  await wait(() => expect(rooms.waiting()).toHaveLength(1))
  await rooms.answer(key, rooms.waiting()[0]!.id, '好')
  await done()
  const [item] = await rooms.items(key)
  await rooms.setItem(key, item!.id, { owner: '查' })
  await rooms.comment(key, item!.id, { id: crypto.randomUUID(), text: '@查 直接发送' })
  expect(rooms.waiting().map(ask => ask.kind)).toEqual(['research', 'research'])
  expect(queries).toEqual([])
})

test('三家启动参数保持逐次审批，显式模型优先', async () => {
  const { rooms, options, send, done, trace, draft, key } = await setup()
  options.defaults = async () => ({ model: '默认分工' })
  const team = draft.members.slice(0, 3)
  team[0] = { ...team[0]!, model: '指定模型' }
  await rooms.update(key, { members: team })
  await send('@所有人 开始')
  await done()
  const records = trace()
  const claude = records.find(row => row.agent === 'claude' && row.args).args
  expect(claude).toContain('--permission-prompt-tool')
  expect(claude[claude.indexOf('--model') + 1]).toBe('指定模型')
  expect(JSON.parse(claude[claude.indexOf('--settings') + 1]).permissions.ask).toEqual(expect.arrayContaining(['Bash', 'Write', 'Edit']))
  expect(records.find(r => r.agent === 'codex' && r.args).args).toEqual(['app-server', '-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false'])
  expect(records.find(r => r.packet?.method === 'thread/start').packet.params).toMatchObject({
    model: '默认分工', approvalPolicy: 'on-request', sandbox: 'read-only', approvalsReviewer: 'user',
  })
  expect(records.find(r => r.agent === 'antigravity' && r.args).args).toEqual(['acp'])
  expect(records.find(r => r.packet?.method === 'session/set_config_option').packet.params).toMatchObject({ configId: 'mode', value: 'default' })
})

test.each([true, false])('查原因和普通手机任务合并取更严一档，查原因先到为 %s', async first => {
  const { send, wait, sent, rooms, turns } = await setup({ access: 'all' })
  await send('@乙 等插话', { origin: 'phone', askFirst: first })
  await wait(() => expect(sent()).toHaveLength(1))
  await send('@乙 要写入 群文件', { origin: 'phone', askFirst: !first })
  await wait(() => expect(rooms.waiting()).toMatchObject([{ kind: 'permit', detail: expect.stringContaining('群文件') }]))
  expect((await turns())[1]!.continued).toBe((await turns())[0]!.id)
})

test.each([
  ["You've hit your 5-hour limit · resets 3:20pm (Asia/Taipei)", 15, 20, '有类型'],
  ["You've hit your 5-hour limit · resets 12:10pm (Asia/Taipei)", 12, 10, ''],
  ["You've hit your 5-hour limit · resets 3pm (Asia/Taipei)", 15, 0, ''],
] as const)('Claude 成功子类型带报错，按本地时间恢复 %s', async (sample, hour, minute, kind) => {
  const { send, wait, turns, options, rooms, done, sent } = await setup()
  const until = +new Date(2026, 11, 24, hour, minute)
  options.now = () => +new Date(2026, 11, 24, 10)
  await send('@甲 ' + kind + '限额样本 ' + sample.replace('Asia/Taipei', Intl.DateTimeFormat().resolvedOptions().timeZone))
  await wait(async () => expect(['limited', 'failed']).toContain((await turns())[0]?.state))
  expect((await turns())[0]).toMatchObject({ state: 'limited', resumeAt: until })
  options.now = () => until
  await rooms.wake()
  await done()
  expect(sent()[1].text).toBe('继续刚才没做完的')
})

test('换过一次新会话，仍能到点接着做', async () => {
  const { send, restart, done, sent, dir, turns } = await setup()
  await send('@甲 首句')
  await done()
  await restart()
  writeFileSync(join(dir, '会话没了'), '')
  writeFileSync(join(dir, '额度'), JSON.stringify({ count: 2 }))
  await send('@甲 额度')
  await done()
  expect(sent()).toHaveLength(3)
  expect(sent()[1].session).not.toBe(sent()[0].session)
  expect((await turns())[1]?.state).toBe('done')
})

test('等到额度恢复才发现会话不存在，仍能换一次新会话', async () => {
  const { send, done, sent, dir, wait, options, turns, rooms } = await setup()
  const until = Date.now() + 60000
  writeFileSync(join(dir, '额度'), JSON.stringify({ count: 1, until }))
  await send('@甲 额度')
  await wait(async () => expect((await turns())[0]?.state).toBe('limited'))
  writeFileSync(join(dir, '会话没了'), '')
  options.now = () => until
  await rooms.wake()
  await done()
  expect((await turns())[0]?.state).toBe('done')
  expect(sent()[1].session).not.toBe(sent()[0].session)
})

test('恢复时间正好是现在，最多重发一次', async () => {
  const { options, dir, send, done, sent, turns } = await setup()
  const until = Date.now()
  options.now = () => until
  writeFileSync(join(dir, '额度'), JSON.stringify({ count: 9, until }))
  await send('@甲 额度')
  await done()
  expect(sent()).toHaveLength(2)
  expect((await turns())[0]).toMatchObject({ state: 'failed', problem: 'quota' })
})

test.each(['允许', '拒绝', '改为都不用问'])('整轮联网申请，%s后回执和重开的记录都按本轮算', async mode => {
  const h = await setup()
  await h.send('@乙 本轮联网')
  await h.wait(() => expect(h.rooms.waiting()).toHaveLength(1))
  const [ask] = h.rooms.waiting()
  expect(ask).toMatchObject({ permit: { kind: 'permissions', scope: 'turn' }, options: ['允许这一轮', '不允许'] })
  expect(ask!.text).toContain('联网')
  expect(ask!.text).toContain('这一轮后面的步骤也能用')
  expect(await h.rooms.answer(h.key, ask!.id, '允许这一次')).toBe(false)
  const answer = mode === '拒绝' ? '不允许' : '允许这一轮'
  if (mode === '改为都不用问') await h.rooms.update(h.key, { access: 'all' })
  else expect(await h.rooms.answer(h.key, ask!.id, answer)).toBe(true)
  await h.done()
  expect(h.trace().filter(row => row.packet?.result?.scope).map(row => row.packet.result))
    .toEqual([{ scope: 'turn', permissions: mode === '拒绝' ? {} : { network: { enabled: true } } }])
  await h.restart()
  expect((await h.turns())[0]?.asked).toMatchObject([{ answer, text: ask!.text, permit: ask!.permit }])
})
