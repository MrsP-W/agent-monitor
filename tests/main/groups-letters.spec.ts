import { appendFile, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Groups } from '../../src/main/groups.ts'
import { handoff } from '../../src/main/handoff.ts'
import { openAsks } from '../../src/shared/dispatch.ts'
import { setup, until } from './groups-fixture.ts'

const mine = async (groups: Groups, key = 'cg-1') => (await groups.chat(key))!.messages.filter(message => message.from === 'me')
const said = (n: number) => `99999999-0000-4000-8000-00000000000${n}`

it('没送到的回答撤回以后，那道题重新等他定，总看板、交接和角标都当没说过', async () => {
  const at = await setup(), groups = at.open()
  await groups.say('cg-1', '问我')
  await until(() => expect(groups.count).toBe(0))
  const ask = (await groups.chat('cg-1'))!.messages.find(message => message.kind === 'ask')!
  await writeFile(join(at.dir, '暂停记录'), '')
  expect(await groups.say('cg-1', '甲', ask.id)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  await groups.shutdown()
  await rm(join(at.dir, '暂停记录'))
  at.onAsks.mockClear()
  const again = at.open()
  await again.resume()
  expect((await at.letters()).map(({ text, ask }) => [text, ask])).toEqual([['甲', ask.id]])
  expect(openAsks((await again.chat('cg-1'))!.messages)).toEqual(new Set([ask.id]))
  expect((await again.board())!.items).toMatchObject([{ kind: 'ask', id: 'ask:' + ask.id }])
  expect(at.onAsks.mock.calls.at(-1)![0]).toHaveLength(1)
  expect((await again.decisions())!.items).toEqual([])
  const log = (await again.chat('cg-1'))!.messages
  expect(handoff(log, { historyPath: '/群记录', dir: at.dir })).not.toContain('总指挥：甲')
  expect(log.some(message => message.withdraws)).toBe(false)
})

it('立项的首条没送到只撤回，不放进没发出去；用同一个编号再来会真发出去', async () => {
  const at = await setup([]), groups = at.open()
  const caseId = '12345678-0000-4000-8000-000000000001', first = caseId + ':1000', id = '12345678-0000-4000-8000-0000000003e8'
  const key = await groups.registerProject(at.dir, caseId, '依据产品说明.md', {})
  await writeFile(join(at.dir, '暂停记录'), '')
  expect(await groups.say(key, '先做样稿', undefined, [], false, '', first)).toBe('ok')
  const stage = said(1)
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await groups.shutdown()
  await rm(join(at.dir, '暂停记录'))
  const again = at.open()
  await again.resume()
  expect(await at.letters()).toEqual([])
  expect((await again.chat(key))!.messages.filter(message => message.id === id)).toEqual([])
  expect(await again.say(key, '先做样稿', undefined, [], false, '', first)).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(2))
  await until(() => expect(again.count).toBe(0))
  // 「开始」发的首条也一样。
  await writeFile(join(at.dir, '暂停记录'), '')
  expect(await again.stage.send(key, '做第二阶段', stage, 'start')).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(3))
  await again.shutdown()
  const last = at.open()
  await last.resume()
  expect(await at.letters()).toEqual([])
  expect((await last.chat(key))!.messages.filter(message => message.id === stage)).toEqual([])
})

it('发话带编号：格式不对的拒绝，已经在群里的不重复送，也不去翻对话记录', async () => {
  const at = await setup(), groups = at.open(), id = said(1)
  for (const bad of ['', '编号', id.toUpperCase().replace('9', 'A'), id + ':', id + ':1x', id + '0']) expect(await groups.say('cg-1', '你好', undefined, [], false, undefined, bad), bad).toBe('failed')
  expect(await groups.say('cg-1', '你好', undefined, [], false, undefined, id)).toBe('ok')
  await until(() => expect(groups.count).toBe(0))
  const read = vi.spyOn(groups as unknown as { unrecorded: () => unknown }, 'unrecorded')
  expect(await groups.say('cg-1', '你好', undefined, [], false, undefined, id)).toBe('ok')
  expect(await groups.say('cg-1', '再说一句', undefined, [], false, undefined, said(2))).toBe('ok')
  await until(async () => expect(await at.texts()).toEqual(['你好', '再说一句']))
  expect(read.mock.calls.filter(([, delivery]: unknown[]) => (delivery as { offset: number }).offset === 0)).toEqual([])
  // 问进度的那句也认编号。
  for (let time = 0; time < 2; time++) expect(await groups.say('cg-1', '进度如何', undefined, [], false, undefined, said(3))).toBe('ok')
  expect((await mine(groups)).map(message => message.id)).toEqual([id, said(2), said(3)])
})

it('重开后查一句话送到没有：群里有就是送到，撤回了、从没开过对话就是没送到，只有原文一样的说不准', async () => {
  const at = await setup(), groups = at.open()
  const letter = (n: number, text: string, more = {}) => ({ id: said(n), root: 'cg-1', key: 'cg-1', at: 1000 + n, text, ...more })
  expect(await groups.delivered(letter(1, '你好'))).toBe('unsent')
  expect(await groups.delivered(letter(1, '你好', { key: '没有这个群' }))).toBe('unsent')
  await groups.say('cg-1', '你好', undefined, [], false, undefined, said(1))
  await until(() => expect(groups.count).toBe(0))
  expect(await groups.delivered(letter(1, '你好'))).toBe('sent')
  expect(await groups.delivered(letter(2, '你好'))).toBe('unsure')
  expect(await groups.delivered(letter(2, '没说过'))).toBe('unsent')
  await groups.shutdown()
  // 送进了对话、群记录没来得及写：认得编号，把群记录补上。
  const path = groups['logPath']('cg-1'), rows = (await readFile(path, 'utf8')).trim().split('\n')
  await writeFile(path, rows.filter(line => JSON.parse(line).id !== said(1)).join('\n') + '\n')
  const again = at.open()
  expect(await again.delivered(letter(1, '你好', { look: true, task: 'new' }))).toBe('sent')
  expect(await mine(again)).toMatchObject([{ id: said(1), at: 1001, text: '你好', look: true, task: 'new' }])
  expect(await at.texts()).toHaveLength(1)
  await appendFile(path, JSON.stringify({ id: '撤', at: 1, from: 'claude', kind: 'status', text: '没送到', withdraws: said(1) }) + '\n')
  await again.shutdown()
  const last = at.open()
  expect(await last.delivered(letter(1, '你好'))).toBe('unsent')
  await rm(join(at.project, await at.session() + '.jsonl'))
  expect(await last.delivered(letter(3, '没说过'))).toBe('unsure')
})
