import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { draftId, DraftStore, letterId, type Letter, type Place, type SavedDraft } from '../../src/main/draft-store.ts'

let root: string, store: DraftStore
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'draft-store-')); store = new DraftStore(root) })
afterEach(async () => { await chmod(join(root, 'drafts'), 0o700).catch(() => {}); await rm(root, { recursive: true, force: true }) })

const group = 'dir:/books', at = 1_790_000_000_000
const draft = (text: string, more: Partial<SavedDraft> = {}): SavedDraft => ({ root: group, text, files: [], ...more })
const letter = (text: string, more: Partial<Letter> = {}): Letter => ({ id: randomUUID(), root: group, key: group, at, text, ...more })
/** 关掉再打开：换一个新的来读。 */
const reopen = () => { store = new DraftStore(root) }
const mode = async (path: string) => (await stat(join(root, path))).mode & 0o777
const names = (dir: string) => readdir(join(root, dir))

it('重开后各处的草稿原样都在，清空了就没有', async () => {
  expect(await store.read()).toEqual({ drafts: [], letters: [], broken: [] })
  const full = draft('写到一半', { look: true, aside: true, quoted: [[0, 2]], filled: { text: '写到', step: 1 }, files: ['图.png'],
    aim: { id: 'a', key: group, title: '首页', task: 't', unread: true, ask: 'q', apart: true, look: true, seen: ['q'] } })
  const all: [Place, object][] = [[`say:${group}`, full], [`changes:${group}`, { notes: [{ path: 'a.ts', text: '这里不对' }] }], ['idea', { text: '想做一个书架', files: [randomUUID()] }], ['note:立项', { text: '先只给自己用' }]]
  for (const [place, value] of all) expect(await store.save(place, value)).toBe(true)
  reopen()
  const { drafts, broken } = await store.read()
  expect(broken).toEqual([])
  expect(new Map(drafts.map(item => [item.place, item.value]))).toEqual(new Map(all))
  expect(await mode('drafts')).toBe(0o700)
  expect(await mode(draftId('idea'))).toBe(0o600)

  expect(await store.save('idea', null)).toBe(true)
  // 本来就没有的，再清一次也算好了。
  expect(await store.save('idea', null)).toBe(true)
  reopen()
  expect((await store.read()).drafts.map(item => item.place).sort()).toEqual([`changes:${group}`, 'note:立项', `say:${group}`])
})

it('连着存，留下的一定是最后一次；存完改了手里那份也不影响', async () => {
  const place: Place = `say:${group}`
  const value = { ...draft('') }
  // 前面的长、后面的短，不排队的话先写的会后写完。
  const saves = Array.from({ length: 30 }, (_, i) => { value.text = '字'.repeat((30 - i) * 20_000) + i; return store.save(place, value) })
  value.text = '没存过的'
  // 退出时靠它知道还有没存完的。
  expect(store.count).toBe(1)
  await store.flush()
  expect(store.count).toBe(0)
  reopen()
  expect(((await store.read()).drafts[0]!.value as SavedDraft).text).toBe('字'.repeat(20_000) + 29)
  expect(await Promise.all(saves)).toEqual(saves.map(() => true))
  // 最后一次是清空，也一样。
  void store.save(place, draft('又写了'))
  void store.save(place, null)
  await store.flush()
  expect((await store.read()).drafts).toEqual([])
  expect(await names('drafts')).toEqual([])
})

it('坏了一份只停用那一份：原文件不动，别的照常存、照常读', async () => {
  const place: Place = `say:${group}`, other: Place = 'say:dir:/shop'
  await store.save(place, draft('好的'))
  await store.save(other, draft('另一个群', { root: 'dir:/shop' }))
  const good = JSON.parse(await readFile(join(root, draftId(place)), 'utf8'))
  const bad = ['', '{', 'null', '[]', { ...good, version: 2 }, { ...good, place: other }, { ...good, place: undefined }, { ...good, value: null }, { ...good, value: [] },
    ...[{ text: 1 }, { files: undefined }, { files: [1] }, { root: 'dir:/shop' }, { look: 'yes' }, { aim: { id: 'a' } }, { aim: { id: 'a', key: 'k', look: true, seen: [], unread: 1 } }, { quoted: [[1]] }, { filled: {} }].map(more => ({ ...good, value: { ...good.value, ...more } }))]
  for (const item of bad) {
    const text = typeof item === 'string' ? item : JSON.stringify(item)
    await writeFile(join(root, draftId(place)), text)
    reopen()
    const read = await store.read()
    expect(read.broken, text).toEqual([{ state: 'broken', id: draftId(place), what: expect.stringMatching(/\S/u), effect: expect.stringMatching(/。$/u) }])
    expect(read.drafts.map(one => one.place)).toEqual([other])
    expect(await store.save(place, draft('新写的'))).toBe(false)
    expect(await store.save(place, null)).toBe(false)
    expect(await readFile(join(root, draftId(place)), 'utf8')).toBe(text)
    expect(await store.save(other, draft('照常存', { root: 'dir:/shop' }))).toBe(true)
  }
})

it('内容不合规定的不存；没存上如实说，下一次照常', async () => {
  const place: Place = `say:${group}`
  expect(await store.save(place, { text: '少了别的' })).toBe(false)
  expect(await store.save(place, draft('别的群的', { root: 'dir:/shop' }))).toBe(false)
  expect(await store.save('idea', [] as unknown as object)).toBe(false)
  expect((await store.read())).toEqual({ drafts: [], letters: [], broken: [] })
  await store.save(place, draft('先有一份'))
  await chmod(join(root, 'drafts'), 0o500)
  expect(await store.save(place, draft('写不进去'))).toBe(false)
  await expect(store.sending(letter('也写不进去'))).rejects.toThrow()
  await chmod(join(root, 'drafts'), 0o700)
  expect(await store.save(place, draft('又能写了'))).toBe(true)
  expect((await store.read()).drafts.map(item => item.value)).toEqual([draft('又能写了')])
})

it('没送到的话分三种：送到的删掉，没送到的留着，查不清的写不确定', async () => {
  const [sent, lost, vague, thrown] = [letter('到了', { at: at + 3 }), letter('没到', { at: at + 2, look: true, task: 't', named: '没到' }), letter('说不清', { at: at + 1 }), letter('查的时候出错')]
  for (const item of [sent, lost, vague, thrown]) await store.sending(item)
  // 这一次打开以后发的，正在路上：不列出来，也不去查。
  expect((await store.read()).letters).toEqual([])
  const asked: Letter[] = []
  await store.settle(async item => { asked.push(item); return 'unsent' })
  expect(asked).toEqual([])
  expect(await mode('drafts/sending')).toBe(0o700)
  expect(await mode(letterId(sent.id))).toBe(0o600)

  reopen()
  // 还没查完就打开了窗口：先都写不确定，不当成没送到。
  expect((await store.read()).letters).toEqual([{ ...thrown, unsure: true }, { ...vague, unsure: true }, { ...lost, unsure: true }, { ...sent, unsure: true }])
  await store.settle(async item => {
    asked.push(item)
    if (item.id === thrown.id) throw new Error('读不了')
    return item.id === sent.id ? 'sent' : item.id === lost.id ? 'unsent' : 'unsure'
  })
  expect(asked).toHaveLength(4)
  expect(asked.find(item => item.id === lost.id)).toEqual(lost)
  const after = [{ ...thrown, unsure: true }, { ...vague, unsure: true }, lost]
  expect((await store.read()).letters).toEqual(after)
  expect(await names('drafts/sending')).toHaveLength(3)

  // 再重开一次：定了没送到的不再查，免得他后来说的同一句话被当成它的回执；不确定的再查一遍。
  reopen()
  expect((await store.read()).letters).toEqual(after)
  asked.length = 0
  await store.settle(async item => { asked.push(item); return item.id === vague.id ? 'sent' : 'unsure' })
  expect(asked.map(item => item.id).sort()).toEqual([thrown.id, vague.id].sort())
  expect((await store.read()).letters.map(item => item.id)).toEqual([thrown.id, lost.id])
  await store.clear(lost.id)
  await store.clear(thrown.id)
  await store.clear(thrown.id)
  expect(await names('drafts/sending')).toEqual([])
})

it('后台收下就删；不确定的沿用原编号再发，发的时候不再列着', async () => {
  const one = letter('再发一次')
  await store.sending(one)
  reopen()
  await store.settle(async () => 'unsure')
  expect((await store.read()).letters).toEqual([{ ...one, unsure: true }])
  await store.sending(one)
  expect((await store.read()).letters).toEqual([])
  expect(await names('drafts/sending')).toEqual([`${one.id}.json`])
  await store.clear(one.id)
  reopen()
  expect((await store.read()).letters).toEqual([])
})

it('群里撤回来的话直接放进没发出去，同一句只留一份', async () => {
  const one = letter('退出前没交到手上', { files: [{ id: randomUUID(), name: '图.png', kind: 'image', size: 3 }] })
  await store.unsent(one)
  await store.unsent(one)
  expect((await store.read()).letters).toEqual([one])
  await store.settle(async () => 'sent')
  expect((await store.read()).letters).toEqual([one])
})

it('坏了一句没送到的话，不影响别的话和草稿', async () => {
  const good = letter('好的'), bad = letter('坏的')
  for (const item of [good, bad]) await store.sending(item)
  await store.save('idea', { text: '想法' })
  reopen()
  for (const item of ['{', JSON.stringify({ version: 1, state: 'sending', letter: { ...bad, id: good.id } }), JSON.stringify({ version: 1, state: '别的', letter: bad }), JSON.stringify({ version: 1, state: 'unsent', letter: { ...bad, text: 1 } })]) {
    await writeFile(join(root, letterId(bad.id)), item)
    const asked: string[] = []
    await store.settle(async one => { asked.push(one.id); return 'unsure' })
    expect(asked).toEqual([good.id])
    const read = await store.read()
    expect(read.letters.map(one => one.id)).toEqual([good.id])
    expect(read.drafts).toHaveLength(1)
    expect(read.broken.map(one => one.id)).toEqual([letterId(bad.id)])
    await expect(store.sending(bad)).rejects.toThrow()
    expect(await readFile(join(root, letterId(bad.id)), 'utf8')).toBe(item)
  }
})

it('内容不合规定的话不存：存进去自己读不回来，原话就再也看不到了', async () => {
  const kept = letter('先有一份')
  await store.unsent(kept)
  for (const more of [{ look: null }, { text: 1 }, { key: undefined }, { at: NaN }, { at: '今天' }, { task: 1 }, { apart: 'yes' }, { files: ['图.png'] }, { files: null }]) {
    const bad = { ...letter('原话'), ...more } as unknown as Letter
    await expect(store.sending(bad), JSON.stringify(more)).rejects.toThrow('没有存')
    await expect(store.unsent(bad), JSON.stringify(more)).rejects.toThrow('没有存')
    // 同一个编号已经存好的那份，也不能被换成坏的。
    await expect(store.unsent({ ...bad, id: kept.id })).rejects.toThrow('没有存')
  }
  for (const bad of [null, undefined, 'x']) await expect(store.sending(bad as unknown as Letter)).rejects.toThrow()
  expect(await names('drafts/sending')).toEqual([`${kept.id}.json`])
  reopen()
  expect(await store.read()).toEqual({ drafts: [], letters: [kept], broken: [] })
})

it('编号要当文件名，不是正经编号的不收', async () => {
  for (const id of ['../../逃出去', '', 'a/b', `${randomUUID()}:5`]) {
    await expect(store.sending(letter('x', { id }))).rejects.toThrow()
    await expect(store.clear(id)).rejects.toThrow()
  }
  expect(await readdir(root)).toEqual([])
})

it('写到一半断电留下的临时文件不算草稿，也不算坏', async () => {
  await store.save('idea', { text: '想法' })
  await writeFile(join(root, draftId('idea') + '.0a1b2c.tmp'), '{"ver')
  await mkdir(join(root, 'drafts', 'sending'), { recursive: true })
  await writeFile(join(root, 'drafts', 'sending', '.DS_Store'), '')
  const read = await store.read()
  expect(read.drafts).toHaveLength(1)
  expect(read.broken).toEqual([])
})
