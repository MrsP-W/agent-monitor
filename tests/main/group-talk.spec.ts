import { createHash } from 'node:crypto'
import { appendFile, chmod, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { DraftStore } from '../../src/main/draft-store.ts'
import { parseSpeech, type Groups } from '../../src/main/groups.ts'
import type { DispatchRun } from '../../src/shared/dispatch.ts'
import { setup, until } from './groups-fixture.ts'

/** 发话、停下、重启接回和登记读写。 */
const logPath = (store: string, key = 'cg-1') => join(store, createHash('sha256').update(key).digest('hex').slice(0, 24) + '.jsonl')
const live = (groups: Groups, key = 'cg-1') => groups['live'].get(key)
const run = (id: string, session: string): DispatchRun => ({ id, session, agent: 'codex', role: 'write', model: 'm', title: '改查询', dir: '/p', state: 'running', startedAt: Date.now(), lastAt: Date.now(), steps: [], files: 0 })
const use = (tool_name: string, tool_input: object) => '动手：' + JSON.stringify({ hook_event_name: 'PreToolUse', tool_name, tool_input })

it('拍板题超过四个选项时，多出来的按原样写回正文，不直接消失', () => {
  expect(parseSpeech('【等你拍板】用哪种登录？\n\n先看成本。\n- 微信\n- 手机号\n- 邮箱\n- 密码\n- **都不要**\n- 以后再说')).toEqual([{
    kind: 'ask', options: ['微信', '手机号', '邮箱', '密码'],
    text: '用哪种登录？\n\n先看成本。\n\n还有这些选法，可以直接打字回答：\n- 都不要\n- 以后再说',
  }])
  expect(parseSpeech('【等你拍板】用哪种？\n- 甲\n- 乙\n- 丙\n- 丁')).toEqual([{ kind: 'ask', text: '用哪种？', options: ['甲', '乙', '丙', '丁'] }])
})

it('选项写在最后，中间空一行也不漏；背景里列的几点不变成按钮', () => {
  const ask = (text: string) => parseSpeech('【等你拍板】' + text).map(({ text, options }) => ({ text, options }))
  // 总负责在背景后面又列了两点，再空一行写选项。
  const told = '先补编号吗？\n先补再上线：改好你再点。\n照现在上线：首页看不到编号。\n\n背景：检查过了。\n另外两点：\n- 没找到网址。\n- 清单里写着有编号，所以我建议先补。'
  expect(ask(told + '\n\n- 先补再上线\n- 照现在上线')).toEqual([{ text: told, options: ['先补再上线', '照现在上线'] }])
  expect(ask('接着做吗？\n另外两点：\n- 还差一张图。\n- 图明天给。\n\n- 接着做')).toEqual([{ text: '接着做吗？\n另外两点：\n- 还差一张图。\n- 图明天给。', options: ['接着做'] }])
  // 每个选项之间都空一行的，还是同一组。
  expect(ask('用哪种？\n- 甲\n\n- 乙\n\n- 丙')).toEqual([{ text: '用哪种？', options: ['甲', '乙', '丙'] }])
  // 前面写过「选项名：会怎样」的，隔了空行也是选项。
  const named = '用哪种？\n甲：快。\n**乙**：稳。\n都不要：先放着。'
  expect(ask(named + '\n\n- 甲\n- 乙\n\n- 都不要')).toEqual([{ text: named, options: ['甲', '乙', '都不要'] }])
  // 没写过名字、中间空了一行：哪一组都不能丢，先后也不变，不然「推荐」会标错。
  expect(ask('用哪种？\n- 甲\n- 乙\n\n- 都不要')).toEqual([{ text: '用哪种？', options: ['甲', '乙', '都不要'] }])
  expect(ask('用哪种？\n我建议甲。\n\n- 甲\n\n- 乙\n- 丙')).toEqual([{ text: '用哪种？\n我建议甲。', options: ['甲', '乙', '丙'] }])
  expect(ask('首页的颜色：\n- 甲\n- 乙\n\n- 都不要')).toEqual([{ text: '首页的颜色：', options: ['甲', '乙', '都不要'] }])
  expect(ask('用哪种？\n可以选：\n- 甲\n- 乙\n\n- 都不要')).toEqual([{ text: '用哪种？\n可以选：', options: ['甲', '乙', '都不要'] }])
  expect(ask('用哪种？\n- 用甲。\n- 用乙。\n\n- 都不要。')).toEqual([{ text: '用哪种？', options: ['用甲。', '用乙。', '都不要。'] }])
  // 上面那句没带冒号，或者几点后面没带句号，看得出一样就不当选项。
  expect(ask('先补吗？\n背景：检查过了。\n- 没找到网址。\n- 清单里有编号。\n\n- 先补\n- 不补')).toEqual([{ text: '先补吗？\n背景：检查过了。\n- 没找到网址。\n- 清单里有编号。', options: ['先补', '不补'] }])
  expect(ask('先补吗？\n另外两点：\n- 没找到网址\n- 清单里有编号\n\n- 先补\n\n- 不补')).toEqual([{ text: '先补吗？\n另外两点：\n- 没找到网址\n- 清单里有编号', options: ['先补', '不补'] }])
})

it('话已经送到 Claude，只是登记没存上，仍算发出去，下次存盘一起补上', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '第一句')
  await until(() => expect(groups.count).toBe(0))
  const save = vi.spyOn(groups, 'save' as never).mockRejectedValue(new Error('ENOSPC') as never)
  expect(await groups.say('cg-1', '第二句')).toBe('ok')
  await until(async () => expect((await at.said(groups)).at(-1)![2]).toBe('答：第二句'))
  await until(() => expect(groups.count).toBe(0))
  save.mockRestore()
  expect(await groups.say('cg-1', '第三句')).toBe('ok')
  await until(() => expect(groups.count).toBe(0))
  expect((await at.entry()).turns).toHaveLength(3)
})

it('重启后接着干了，登记没存上也算接回，不卡在忙；没送到的话已经收走的，下次不会又冒出来', async () => {
  for (const text of ['一直干', '第一句']) {
    const at = await setup(), groups = at.open(), pause = join(at.dir, '暂停记录'), unread = text === '第一句'
    if (unread) await writeFile(pause, '')
    await groups.say('cg-1', text)
    await until(async () => expect(await at.texts()).toHaveLength(1))
    if (!unread) await until(() => expect(live(groups)!.reads).toHaveLength(1))
    await groups.shutdown(); await rm(pause, { force: true })
    const again = at.open()
    await again.groups()
    const save = vi.spyOn(again, 'save' as never).mockRejectedValue(new Error('ENOSPC') as never)
    await again.resume()
    await until(async () => expect(await at.texts()).toHaveLength(unread ? 1 : 2))
    await until(() => expect(again.count).toBe(0))
    expect((await at.letters()).map(letter => letter.text)).toEqual(unread ? ['第一句'] : [])
    save.mockRestore()
    if (!unread) continue
    // 他在「没发出去」里点了不要。
    await new DraftStore(join(at.home, 'data')).clear((await at.letters())[0]!.id)
    await at.open().resume()
    expect(await at.letters()).toEqual([])
    expect((await readFile(logPath(at.store), 'utf8')).split('withdraws')).toHaveLength(2)
  }
})

it('聊天记录最后一行没写完整时，接着说的那句重启后还在', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '第一句')
  await until(() => expect(groups.count).toBe(0))
  await groups.shutdown()
  await appendFile(logPath(at.store), '{"id":"x","at":1,"from":"cla')
  const again = at.open()
  await again.say('cg-1', '第二句')
  await until(() => expect(again.count).toBe(0))
  await again.shutdown()
  expect((await at.said(at.open())).map(m => m[2])).toEqual(['第一句', '答：第一句', '第二句', '答：第二句'])
})

it('从只看切到动手做，读到了只是没来得及登记就重启，照旧能改；还没读到的放进没发出去，再发时能改', async () => {
  for (const heard of [false, true]) {
    const at = await setup(), groups = at.open(), pause = join(at.dir, '暂停记录')
    await groups.say('cg-1', '先看看', undefined, undefined, true)
    // 权限不同的话不合成一轮：前一句干完，后一句才送得出去。
    await until(() => expect(groups.count).toBe(0))
    await writeFile(heard ? join(at.dir, '没读到') : pause, '')
    await groups.say('cg-1', heard ? '一直干' : use('Edit', { file_path: 'a' }))
    await until(async () => expect(await at.texts()).toHaveLength(2))
    await groups.shutdown()
    await rm(join(at.dir, '没读到'), { force: true }); await rm(pause, { force: true })
    const again = at.open()
    await again.resume()
    if (!heard) {
      const [letter] = await at.letters()
      expect([letter!.look, (await at.texts()).length]).toEqual([undefined, 2])
      expect(await again.say('cg-1', letter!.text, undefined, undefined, false, undefined, letter!.id)).toBe('ok')
    }
    await until(async () => expect(await at.texts()).toHaveLength(3))
    await until(() => expect(live(again)?.look, String(heard)).toBe(false))
    // 不再因为只看被拦，按平时动手前的规矩先要标准。
    if (!heard) await until(async () => expect((await at.said(again)).at(-1)![2]).toContain('这件事还没列标准'))
  }
})

it('几句都没送到时一起放进没发出去，各自记着是不是只看，再发只看的那句仍不能改', async () => {
  const at = await setup(), groups = at.open(), pause = join(at.dir, '暂停记录')
  await groups.say('cg-1', '先看看', undefined, undefined, true)
  await until(() => expect(groups.count).toBe(0))
  await writeFile(pause, '')
  await groups.say('cg-1', '一直干')
  await groups.say('cg-1', use('Edit', { file_path: 'a' }), undefined, undefined, true)
  // 最后一句权限不同，还留着没送；说出口起就按只看。
  await until(async () => expect(await at.texts()).toHaveLength(2))
  expect([live(groups)!.held.length, live(groups)!.look]).toEqual([1, true])
  await groups.shutdown(); await rm(pause)
  const again = at.open()
  await again.resume()
  expect(live(again)).toBeUndefined()
  const letters = await at.letters(), look = letters.find(letter => letter.look)!
  expect(letters.map(letter => [letter.text, letter.look]).sort()).toEqual([['一直干', undefined], [use('Edit', { file_path: 'a' }), true]].sort())
  await again.say('cg-1', look.text, undefined, undefined, true, undefined, look.id)
  await until(async () => expect((await at.said(again)).at(-1)![2]).toContain('"permissionDecision":"deny"'))
  expect([(await at.texts()).length, live(again)!.look]).toEqual([3, true])
})

it('先留着的那句和这一轮里说过的一句一字不差，断电重开后也放进没发出去，不拿前一句的记录抵', async () => {
  const at = await setup(), groups = at.open(), saved = join(at.home, '断电')
  await groups.say('cg-1', '一直干', undefined, undefined, true)
  await until(async () => expect(await readFile(join(at.project, await at.session() + '.jsonl'), 'utf8')).toContain('一直干'))
  await groups.say('cg-1', '把标题改短')
  await groups.say('cg-1', '一直干', undefined, undefined, true)
  await until(async () => expect((await at.entry()).holding?.inputs).toHaveLength(3))
  const { id } = (await groups.chat('cg-1'))!.messages.at(-1)!
  await cp(at.store, saved, { recursive: true })
  await groups.shutdown()
  await rm(at.store, { recursive: true }); await rm(join(at.home, 'data'), { recursive: true, force: true }); await cp(saved, at.store, { recursive: true })
  const again = at.open()
  await again.resume()
  expect((await at.letters()).map(letter => [letter.text, letter.look])).toEqual([['把标题改短', undefined], ['一直干', true]])
  const { messages } = (await again.chat('cg-1'))!
  expect(messages.filter(message => message.from === 'me').map(message => message.text)).toEqual(['一直干'])
  expect(messages.some(message => message.id === id)).toBe(false)
})

it.each(['还没交出去', '前一句做完、写给它了、它还没读到', 'Claude 收到了、没来得及勾掉', '点了都停下', '都读到、做完了'])('忙的时候补的话，断电重开后不会只剩群里一句「已发出」：%s', async how => {
  const at = await setup(), groups = at.open(), pause = join(at.dir, '暂停记录'), held = use('Edit', { file_path: 'a' }), saved = join(at.home, '断电')
  await groups.say('cg-1', '先看看', undefined, undefined, true)
  await until(() => expect(groups.count).toBe(0))
  await writeFile(pause, '')
  await groups.say('cg-1', '一直干')
  await groups.say('cg-1', held, undefined, undefined, true)
  // 写给它、它还没读到的那句，和先留着的那句，都登记着。
  await until(async () => expect((await at.entry()).holding?.inputs).toMatchObject([{ message: { text: '一直干' } }, { message: { text: held } }]))
  expect(live(groups)!.held).toHaveLength(1)
  const mine = (await groups.chat('cg-1'))!.messages.filter(message => message.from === 'me').slice(-2), lost = how === '还没交出去' || how.startsWith('前一句做完')
  if (how === 'Claude 收到了、没来得及勾掉' || how === '都读到、做完了') await appendFile(join(at.project, await at.session() + '.jsonl'), mine.map(({ id, text }) => JSON.stringify({ type: 'user', uuid: id, message: { content: [{ type: 'text', text }] } }) + '\n').join(''))
  if (how === '点了都停下') { expect(await groups.halt('cg-1')).toBe(true); await until(() => expect(groups.count).toBe(0)) }
  if (how.includes('做完')) { live(groups)!.child.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success' }) + '\n'); await until(() => expect(live(groups)!.held).toHaveLength(0)) }
  if (how === '都读到、做完了') { live(groups)!.child.stdout.emit('data', JSON.stringify({ type: 'result', subtype: 'success' }) + '\n') }
  if (how === '点了都停下' || how === '都读到、做完了') await until(async () => expect((await at.entry()).holding).toBeUndefined())
  // 断电：退出时的收尾一样也没做。
  await cp(at.store, saved, { recursive: true })
  await groups.shutdown(); await rm(pause)
  await rm(at.store, { recursive: true }); await cp(saved, at.store, { recursive: true })
  const said = (await at.texts()).length, again = at.open()
  await again.resume()
  const { messages } = (await again.chat('cg-1'))!
  expect((await at.letters()).map(letter => [letter.id, letter.text, letter.look])).toEqual(lost ? mine.map(({ id, text, look }) => [id, text, look]) : [])
  expect(mine.map(({ id }) => messages.some(message => message.id === id))).toEqual([!lost, !lost])
  expect((await at.entry()).holding).toBeUndefined()
  // 不替他再发。
  expect(await at.texts()).toHaveLength(said)
})

const broken = async (store: string) => (await readdir(store)).filter(name => name.startsWith('groups.json.broken-'))

it('群登记坏了就换回上一份能用的，坏的另存，并告诉使用者', async () => {
  const at = await setup(), groups = at.open(), file = join(at.store, 'groups.json')
  await groups.say('cg-1', '第一句')
  await until(() => expect(groups.count).toBe(0))
  const session = await at.session()
  expect((await groups.groups())!.registry).toBeUndefined()
  await groups.shutdown()
  expect((await stat(file + '.bak')).mode & 0o777).toBe(0o600)
  for (const bad of ['{"cg-1":{"dir":', '', 'null', '{"cg-1":null}']) {
    await writeFile(file, bad)
    const again = at.open(), snapshot = (await again.groups())!
    expect(snapshot.registry, bad).toBe('restored')
    expect(snapshot.groups.map(g => g.key)).toEqual(['cg-1'])
    expect(await at.session()).toBe(session)
    const kept = await broken(at.store)
    expect(kept).toHaveLength(1)
    expect(await readFile(join(at.store, kept[0]!), 'utf8')).toBe(bad)
    expect((await stat(join(at.store, kept[0]!))).mode & 0o777).toBe(0o600)
    await again.shutdown()
    await rm(join(at.store, kept[0]!))
  }
  // 整份不见了也一样，不当成从没建过群。
  const again = at.open()
  await rm(file)
  expect((await again.groups())!).toMatchObject({ registry: 'restored', groups: [{ key: 'cg-1' }] })
})

it('没有能用的上一份时说明原因，不拿空的盖掉坏文件；文件修好后不用重开就能读', async () => {
  for (const backup of [undefined, '{"坏']) {
    const at = await setup(), groups = at.open(), file = join(at.store, 'groups.json'), good = await readFile(file, 'utf8')
    await writeFile(file, '{"cg-1":{"dir":')
    if (backup) await writeFile(file + '.bak', backup)
    expect(await groups.groups()).toMatchObject({ registry: 'broken', groups: [] })
    expect(await groups.say('cg-1', '第一句')).toBe('failed')
    await expect(groups.registerProject(at.dir, '编号', '分工', {})).rejects.toThrow()
    expect(await readFile(file, 'utf8')).toBe('{"cg-1":{"dir":')
    await writeFile(file, good)
    const fixed = (await groups.groups())!
    expect(fixed.groups.map(g => g.key)).toEqual(['cg-1'])
    expect(fixed.registry).toBeUndefined()
    expect(await groups.say('cg-1', '第一句')).toBe('ok')
  }
})

it.each(['读不了', '坏了、又写不进'])('主文件%s时，先用现成的上一份；能写了再补，坏的那份只留一份', async reason => {
  const at = await setup(), groups = at.open(), file = join(at.store, 'groups.json')
  await groups.say('cg-1', '第一句')
  await until(() => expect(groups.count).toBe(0))
  await groups.shutdown()
  if (reason === '读不了') await chmod(file, 0)
  else await writeFile(file, '{"坏')
  await chmod(at.store, 0o500)
  const again = at.open()
  try {
    for (let i = 0; i < 2; i++) expect(await again.groups()).toMatchObject({ registry: 'restored', groups: [{ key: 'cg-1' }] })
    // 写不进时不盖掉原来那份。
    await expect(again['save']()).rejects.toThrow()
    expect(await broken(at.store)).toEqual([])
  } finally { await chmod(at.store, 0o700) }
  if (reason !== '读不了') expect(await readFile(file, 'utf8')).toBe('{"坏')
  expect(await again.say('cg-1', '第二句')).toBe('ok')
  await until(() => expect(again.count).toBe(0))
  expect(Object.keys(JSON.parse(await readFile(file, 'utf8')))).toEqual(['cg-1'])
  expect(await broken(at.store)).toHaveLength(1)
})

it('主文件读不了、也没有上一份时，说明是读不了，不说成坏了', async () => {
  const at = await setup(), groups = at.open(), file = join(at.store, 'groups.json')
  await chmod(file, 0)
  expect(await groups.groups()).toMatchObject({ registry: 'unreadable', groups: [], folder: '~/store' })
  await chmod(file, 0o600)
  expect((await groups.groups())!).toMatchObject({ groups: [{ key: 'cg-1' }] })
})

it('启动时登记坏着，换回好的以后，被打断的事自己接回', async () => {
  const at = await setup(), groups = at.open(), file = join(at.store, 'groups.json')
  await groups.say('cg-1', '一直干')
  // 记进对话记录了才算它读到，不然重开时会当成没送到收回。
  await until(async () => expect(await readFile(join(at.project, await at.session() + '.jsonl'), 'utf8')).toContain('一直干'))
  await groups.shutdown()
  const good = await readFile(file, 'utf8')
  expect(JSON.parse(good)['cg-1'].interrupted).toBeDefined()
  for (const path of [file, file + '.bak']) await writeFile(path, '{"坏')
  const again = at.open()
  await expect(again.resume()).rejects.toThrow()
  expect((await again.groups())!.registry).toBe('broken')
  await writeFile(file, good)
  expect((await again.groups())!.groups.map(g => g.key)).toEqual(['cg-1'])
  await until(async () => expect((await at.said(again)).map(m => m[2])).toContain('监控台重启了，接着干。'))
  await until(async () => expect((await at.entry()).interrupted).toBeUndefined())
  expect((await at.said(again)).filter(m => m[2] === '监控台重启了，接着干。')).toHaveLength(1)
  // 换回来的那份是好的，再存盘时不能又当成坏的挪走。
  expect(await broken(at.store)).toEqual([])
})

it('主文件只是一时读不了，先用上一份、不挪走它；能读了就以它为准，这期间改过的也留着', async () => {
  const at = await setup(), groups = at.open(), file = join(at.store, 'groups.json')
  await groups.say('cg-1', '第一句')
  await until(() => expect(groups.count).toBe(0))
  await groups.shutdown()
  const old = JSON.parse(await readFile(file, 'utf8'))
  await writeFile(file + '.bak', JSON.stringify(old))
  await writeFile(file, JSON.stringify({ ...old, 'cg-1': { ...old['cg-1'], past: ['后来的'] }, 刚另开的: { dir: at.dir } }))
  await chmod(file, 0)
  const again = at.open()
  expect((await again.groups())!.registry).toBe('restored')
  expect(await broken(at.store)).toEqual([])
  const index = await again['index']()
  expect(Object.keys(index)).toEqual(['cg-1'])
  index['这期间加的'] = { dir: at.dir } as never
  await chmod(file, 0o600)
  expect((await again.groups())!.registry).toBeUndefined()
  await again['save']()
  const saved = JSON.parse(await readFile(file, 'utf8'))
  expect(Object.keys(saved).sort()).toEqual(['cg-1', '刚另开的', '这期间加的'].sort())
  expect(saved['cg-1'].past).toEqual(['后来的'])
  expect(await broken(at.store)).toEqual([])
})

it('运行中主文件被写坏，不拿坏的那份当备份', async () => {
  const at = await setup(), groups = at.open(), file = join(at.store, 'groups.json')
  await groups.say('cg-1', '第一句')
  await until(() => expect(groups.count).toBe(0))
  await writeFile(file, '{"坏')
  await groups.say('cg-1', '第二句')
  await until(() => expect(groups.count).toBe(0))
  expect(JSON.parse(await readFile(file + '.bak', 'utf8'))).toHaveProperty('cg-1')
  expect((await at.entry()).turns).toHaveLength(2)
})

it('群里说过四百条以后，开工时写下的岗位分工还在', async () => {
  const at = await setup(), base = Date.now() - 1_000_000
  await mkdir(at.store, { recursive: true })
  await writeFile(logPath(at.store), [
    { id: 'committee:立项', at: base, from: 'claude', kind: 'note', text: '岗位分工' },
    ...Array.from({ length: 450 }, (_, i) => ({ id: `n${i}`, at: base + 1 + i, from: 'codex', kind: 'status', text: `第 ${i} 条` })),
  ].map(m => JSON.stringify(m) + '\n').join(''))
  const { messages } = (await at.open().chat('cg-1'))!
  expect(messages.slice(0, 2).map(m => m.id)).toEqual(['committee:立项', 'n50'])
  expect(messages).toHaveLength(401)
})

const stopped = '都停下了，已经改的文件留着。再说一句就接着干。'
const signedOut = { state: { agent: 'claude' as const, available: false, problem: 'signed-out' as const }, binary: { path: '', revision: '', directories: [] }, env: {} }

it('刚发完话、Claude 还在启动就点都停下：不再开工，群里说一声', async () => {
  for (const when of ['检查登录', '起进程']) {
    const at = await setup(), groups = at.open(), ready = await at.available(), gate = Promise.withResolvers<typeof ready>()
    let halting: Promise<boolean> | undefined
    if (when === '检查登录') at.available.mockReturnValueOnce(gate.promise)
    else {
      // 取完登录结果、正往下起进程的当口停。
      const sorted = groups['sorted'].bind(groups)
      vi.spyOn(groups, 'sorted' as never).mockImplementation((async (key: string) => {
        if (!halting && at.available.mock.calls.length > 1) halting = groups.halt('cg-1')
        return sorted(key)
      }) as never)
    }
    const calls = at.available.mock.calls.length, saying = groups.say('cg-1', '一直干')
    await until(() => expect(at.available.mock.calls.length).toBeGreaterThan(calls))
    if (when === '检查登录') { halting = groups.halt('cg-1'); await halting; gate.resolve(ready) }
    expect(await saying, when).toBe('failed')
    expect(await halting).toBe(true)
    expect((await at.said(groups)).map(m => m[2])).toEqual([stopped])
    expect(groups.count).toBe(0)
    await expect(at.texts()).rejects.toThrow()
    // 停下以后再说照常开工。
    expect(await groups.say('cg-1', '第一句')).toBe('ok')
    await until(async () => expect((await at.said(groups)).at(-1)![2]).toMatch(/^答：[^]*第一句$/u))
  }
})

it('正在干活时补一句、点选项，立刻都停下：不再另开一个 Claude 去做', async () => {
  for (const ask of [false, true]) {
    const at = await setup(), groups = at.open()
    // 问完还在接着干。
    await groups.say('cg-1', ask ? '事件：' + JSON.stringify(['【等你拍板】用哪个？\n- 甲\n- 乙']) : '一直干')
    await until(async () => expect(await at.texts()).toHaveLength(1))
    if (ask) await until(async () => expect((await at.said(groups)).at(-1)![1]).toBe('ask'))
    const id = ask ? (await groups.chat('cg-1'))!.messages.at(-1)!.id : undefined
    // 额度最多等 0.1 秒，一去读就停，不隔一会儿才看。
    const gate = Promise.withResolvers<[]>(), asked = Promise.withResolvers<void>()
    at.quotas.mockImplementationOnce(() => { asked.resolve(); return gate.promise })
    const saying = groups.say('cg-1', ask ? '甲' : '一直干', id)
    await asked.promise
    expect(await groups.halt('cg-1')).toBe(true)
    gate.resolve([])
    expect(await saying).toBe('failed')
    expect((await at.said(groups)).at(-1)![2]).toBe(stopped)
    expect(await at.calls()).toHaveLength(1)
    expect(groups.count).toBe(0)
  }
})

it('都停下时 Claude 临停前刚派出去的活也一起停', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const session = await at.session(), current = live(groups)!
  current.child.once('close', () => at.runs.push(run('codex-worker/9', session)))
  expect(await groups.halt('cg-1')).toBe(true)
  expect(at.stop.mock.calls).toEqual([['codex-worker/9']])
})

it('接回没成就收掉进程、留着下次接；之后说话和取清单不会互相等', async () => {
  const at = await setup(), groups = at.open(), slow = join(at.dir, '慢答应')
  await groups.say('cg-1', '一直干', undefined, undefined, true)
  await until(async () => expect(await at.texts()).toHaveLength(1))
  at.runs.push(run('codex-worker/1', await at.session()))
  await groups.shutdown()
  await writeFile(slow, '')
  const again = at.open(), resumed = again.resume()
  await until(() => expect(live(again)).toBeTruthy())
  live(again)!.guard(false)
  await resumed
  expect(live(again)).toBeUndefined()
  expect((await at.entry()).interrupted.runs).toEqual(['codex-worker/1'])
  await until(async () => expect((await at.said(again)).at(-1)).toEqual(['claude', 'failed', '监控台重启后没能接着干，上次的事做到一半停着：没连上 Claude Code。在这里说一句，就接着干。']))
  await rm(slow)
  Object.assign(at.runs[0]!, { state: 'done', endedAt: Date.now(), lastAt: Date.now() })
  expect(await again.say('cg-1', '第二句')).toBe('ok')
  expect((await again.groups())!.groups).toHaveLength(1)
  await until(async () => expect((await at.said(again)).at(-1)![2]).toBe('答：第二句'))
  expect((await at.entry()).interrupted).toBeUndefined()
}, 20_000)

it('检查派活不等任何一个群的队列，交回的通知也只补一次', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '开工')
  await until(async () => expect((await at.said(groups)).at(-1)![1]).toBe('plan'))
  at.runs.push(run('codex-worker/1', await at.session()))
  await groups.shutdown()
  let now = Date.now()
  const again = at.open(() => now)
  await again.resume()
  await until(() => expect(live(again)?.waiting.size).toBe(1))
  Object.assign(at.runs[0]!, { state: 'done', endedAt: now, lastAt: now })
  const gate = Promise.withResolvers<'ok'>()
  void again['enqueue']('cg-1', () => gate.promise)
  for (let i = 0; i < 3; i++) {
    now += 2_000
    await Promise.race([again['sweep'](), new Promise((_, reject) => setTimeout(() => reject(new Error('还在等群的队列')), 2_000))])
  }
  gate.resolve('ok')
  await until(async () => expect((await at.texts()).filter(text => text.includes('，报告：'))).toHaveLength(1))
  await until(() => expect(live(again)?.waiting.size).toBe(0))
  now += 2_000
  await again['sweep']()
  await until(() => expect(again.count).toBe(0))
  expect((await at.texts()).filter(text => text.includes('，报告：'))).toHaveLength(1)
})

it('读报告时上一次的交回通知刚好送到，不再送第二次', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '开工')
  await until(async () => expect((await at.said(groups)).at(-1)![1]).toBe('plan'))
  at.runs.push(run('codex-worker/1', await at.session()))
  await groups.shutdown()
  let now = Date.now()
  const again = at.open(() => now)
  await again.resume()
  await until(() => expect(live(again)?.waiting.size).toBe(1))
  Object.assign(at.runs[0]!, { state: 'done', endedAt: now, lastAt: now })
  const gate = Promise.withResolvers<'ok'>(), report = Promise.withResolvers<void>()
  void again['enqueue']('cg-1', () => gate.promise)
  now += 2_000
  await again['sweep']()
  // 第一次的通知排着队，第二次检查正在读报告。
  const detail = at.detail.getMockImplementation()!, reading = vi.fn()
  at.detail.mockImplementation(async id => { reading(); await report.promise; return detail(id) })
  now += 2_000
  const second = again['sweep']()
  await until(() => expect(reading).toHaveBeenCalled())
  gate.resolve('ok')
  await until(() => expect([live(again)?.waiting.size, live(again)?.notifying.size]).toEqual([0, 0]))
  report.resolve()
  await second
  await until(() => expect(again.count).toBe(0))
  expect((await at.texts()).filter(text => text.includes('，报告：'))).toHaveLength(1)
})

it('重启时接不回，说清为什么停着、怎么接着干，每次中断只说一次', async () => {
  for (const [problem, words] of [
    ['signed-out', 'Claude Code 还没登录。登录好以后在这里说一句，就接着干。'],
    ['not-installed', '没找到 Claude Code。装好以后在这里说一句，就接着干。'],
    ['folder-missing', '项目文件夹不在原来的位置。放回去以后在这里说一句，就接着干。'],
  ] as const) {
    const at = await setup(), groups = at.open()
    await groups.say('cg-1', '一直干')
    await until(async () => expect(await at.texts()).toHaveLength(1))
    await groups.shutdown()
    const good = at.available.getMockImplementation()!, away = at.dir + '-搬走'
    if (problem === 'folder-missing') await rename(at.dir, away)
    else at.available.mockResolvedValue({ ...signedOut, state: { ...signedOut.state, problem } } as never)
    const again = at.open()
    await again.resume()
    await again.resume()
    expect((await at.said(again)).slice(1)).toEqual([['claude', 'failed', '监控台重启后没能接着干，上次的事做到一半停着：' + words]])
    expect(at.notify).toHaveBeenCalledTimes(1)
    expect((await again.chat('cg-1'))!.tasks[0]!.state).not.toBe('idle')
    await again.shutdown()
    const third = at.open()
    await third.resume()
    expect(at.notify).toHaveBeenCalledTimes(1)
    if (problem === 'folder-missing') await rename(away, at.dir)
    else at.available.mockImplementation(good)
    expect(await third.say('cg-1', '第二句')).toBe('ok')
    await until(async () => expect((await at.said(third)).at(-1)![2]).toBe('答：第二句'))
    expect((await at.entry()).interrupted).toBeUndefined()
  }
}, 30_000)

it('没送到的那句带的附件找不到了：原话和附件名照样放进没发出去，不带它就能再发', async () => {
  const at = await setup(), groups = at.open(), pause = join(at.dir, '暂停记录')
  const files = await Promise.all(['需求.txt', '还在.txt'].map(name => groups.attach('cg-1', { name, bytes: Buffer.from(name) })))
  await writeFile(pause, '')
  expect(await groups.say('cg-1', '照附件做', undefined, files.map(file => (file as { id: string }).id))).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await groups.shutdown(); await rm(pause)
  const lost = (await at.entry()).interrupted.delivery.inputs[0].message.files[0].id as string
  await rm(join(at.store, 'files', createHash('sha256').update('cg-1').digest('hex').slice(0, 24), lost), { recursive: true })
  const again = at.open()
  await again.resume()
  const [letter] = await at.letters()
  expect([letter!.text, letter!.files!.map(file => file.name)]).toEqual(['照附件做', ['需求.txt', '还在.txt']])
  expect((await at.entry()).interrupted).toBeUndefined()
  expect(await again.say('cg-1', letter!.text, undefined, letter!.files!.map(file => file.id), false, undefined, letter!.id)).toBe('failed')
  expect(await again.say('cg-1', letter!.text, undefined, [letter!.files![1]!.id], false, undefined, letter!.id)).toBe('ok')
  await until(async () => expect((await at.texts())[1]).toContain('还在.txt'))
})

it('退出时等别的群启动，这几秒里崩掉的 Claude 也按中断记下，重启接着干', async () => {
  const at = await setup(['cg-1', 'cg-2'].map((key, i) => ({ key, name: `群${i}`, chats: [{ dir: tmpdir(), hidden: false }] })))
  const groups = at.open(), ready = await at.available(), gate = Promise.withResolvers<typeof ready>()
  await groups.say('cg-1', '一直干')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  at.available.mockReturnValueOnce(gate.promise)
  const other = groups.say('cg-2', '一直干')
  await until(() => expect(at.available.mock.calls.length).toBeGreaterThanOrEqual(3))
  const quitting = groups.shutdown(), current = live(groups)!
  current.child.kill('SIGKILL')
  await current.exited
  await new Promise(resolve => setTimeout(resolve, 50))
  gate.resolve(ready)
  await quitting; await other
  expect(await at.entry()).toHaveProperty('interrupted')
  const again = at.open()
  await again.resume()
  await until(async () => expect((await at.said(again)).at(-1)![2]).toBe('监控台重启了，接着干。'))
})
