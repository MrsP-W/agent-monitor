import { mkdtemp, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DraftStore, type Letter } from '../../src/main/draft-store.ts'
import { sendLetter } from '../../src/main/letters.ts'

const root = 'dir:/甲'
let dir: string, drafts: DraftStore
const letter = (text = '把标题改短'): Letter => ({ id: randomUUID(), root, key: root, text, at: 1 })
const groups = { delivered: vi.fn(async (): Promise<'sent' | 'unsent' | 'unsure'> => 'unsure') }
const send = (one: Letter, answer: string | (() => Promise<string>), already?: string) => {
  const hand = vi.fn(typeof answer === 'string' ? async () => answer : answer)
  return { hand, done: sendLetter<string>(one, { drafts, groups, hand, taken: state => state === 'ok', ...(already !== undefined && { already }) }) }
}
/** 重开一次监控台以后，还列得出哪几句。 */
const after = async () => {
  const again = new DraftStore(dir)
  await again.settle(async () => 'unsent')
  return (await again.read()).letters.map(({ text }) => text)
}
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'letters-')); drafts = new DraftStore(dir); groups.delivered.mockClear().mockResolvedValue('unsure') })
afterEach(() => rm(dir, { recursive: true, force: true }))

it('先存下整句再交给群：交到一半退出，重开后原话还在；群收下了就清掉', async () => {
  const gate = Promise.withResolvers<string>(), { hand, done } = send(letter(), () => gate.promise)
  await vi.waitFor(() => expect(hand).toHaveBeenCalledOnce())
  expect(await after()).toEqual(['把标题改短'])
  gate.resolve('ok')
  expect(await done).toBe('ok')
  expect(await after()).toEqual([])
})

it('群没收下的马上列成没送到，等界面把字放回去以后自己来清', async () => {
  const one = letter()
  expect(await send(one, 'limit').done).toBe('limit')
  expect((await drafts.read()).letters).toEqual([one])
  expect(await after()).toEqual(['把标题改短'])
  await drafts.clear(one.id)
  expect(await after()).toEqual([])
})

it.each([true, false])('收下了、还不知道送没送到的，有了结果才清掉或列出来：%s', async sent => {
  const arrived = Promise.withResolvers<boolean>(), settled = vi.fn(), one = letter()
  expect(await sendLetter(one, { drafts, groups, hand: async () => 'ok', taken: state => state === 'ok', later: { arrived: () => arrived.promise, settled } })).toBe('ok')
  expect(settled).not.toHaveBeenCalled()
  arrived.resolve(sent)
  await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce())
  expect((await drafts.read()).letters).toEqual(sent ? [] : [one])
  expect(await after()).toEqual(sent ? [] : ['把标题改短'])
})

it('存不下就不交给群', async () => {
  const { hand, done } = send({ ...letter(), id: '../越界' }, 'ok')
  expect(await done).toBe('unsaved')
  expect(hand).not.toHaveBeenCalled()
})

const say = `say:${root}` as const, file = { id: 'f', name: '图.png' }
it('交出去以前先清掉说话框里的草稿，末尾多敲的空行不算', async () => {
  await drafts.save(say, { root, text: '把标题改短\n\n', files: ['图.png'] })
  const { hand, done } = send({ ...letter(), files: [file] }, async () => { expect((await drafts.read()).drafts).toEqual([]); return 'ok' })
  expect(await done).toBe('ok')
  expect(hand).toHaveBeenCalledOnce()
})

it.each([
  ['还没写完的另一段', '还没写完的另一段', [], []],
  ['只放了附件、还没写字', '', ['图.png'], []],
  ['很短、正好被这一句包着', '标题', [], []],
  ['字一样、附件不一样', '把标题改短', ['图.png', '表.csv'], [file]],
])('发的不是草稿里那一句时不动它：%s', async (_name, text, names, files) => {
  await drafts.save(say, { root, text, files: names })
  expect(await send({ ...letter(), files }, 'ok').done).toBe('ok')
  expect((await drafts.read()).drafts).toMatchObject([{ value: { text, files: names } }])
})

it('存这一句的时候他又写了别的，新写的留着', async () => {
  await drafts.save(say, { root, text: '把标题改短', files: [] })
  const put = drafts.sending.bind(drafts)
  vi.spyOn(drafts, 'sending').mockImplementationOnce(async one => { await put(one); expect(await drafts.save(say, { root, text: '第二句', files: [] })).toBe(true) })
  expect(await send(letter(), 'ok').done).toBe('ok')
  expect((await drafts.read()).drafts).toMatchObject([{ value: { text: '第二句' } }])
})

it('说不准送到没有的那句再发时先查一遍：早就送到了不再发第二次', async () => {
  const one = letter()
  await send(one, 'failed').done
  // 重开以后查不清送到没有，他点了再发。
  drafts = new DraftStore(dir)
  await drafts.settle(async () => 'unsure')
  groups.delivered.mockResolvedValue('sent')
  const { hand, done } = send(one, 'ok', 'ok')
  expect(await done).toBe('ok')
  expect(hand).not.toHaveBeenCalled()
  expect(groups.delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: one.id }))
  expect(await after()).toEqual([])
})

it('说不准的那句放回了输入框、原来那份已经清掉，再发时照样先查一遍；平常的一句不用查', async () => {
  const one = letter()
  await drafts.save(say, { root, text: one.text, files: [], letter: one.id })
  groups.delivered.mockResolvedValue('sent')
  const again = send(one, 'ok', 'ok')
  expect(await again.done).toBe('ok')
  expect(again.hand).not.toHaveBeenCalled()
  expect(groups.delivered).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: one.id }))
  const plain = send(letter('另一句'), 'ok', 'ok')
  await plain.done
  expect(plain.hand).toHaveBeenCalledOnce()
  expect(groups.delivered).toHaveBeenCalledOnce()
})
