// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { maxChangeLines, type ChangeFile, type ChangeLine, type ChangePlace, type ChangesSnapshot, type ChangeText, type CommitResult, type MergeResult } from '../../src/shared/changes.ts'
import type { ProjectBridge, ProjectSnapshot } from '../../src/shared/project.ts'
import { maxGroupText, type DispatchBridge, type DispatchRun, type GroupChat, type GroupInfo, type GroupSay } from '../../src/shared/dispatch.ts'
import { forgetChanges, pendingNotes, unsentChanges } from '../../src/renderer/workbench/DispatchChanges.tsx'
import { mentions } from '../../src/main/direct-dispatch.ts'
import { DISPATCH_REFRESH_MS, DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { conflictText, mergePathsText, mergeRefusedText, defaultSay, saidGoal, fileKey, notesText, notesTooLong, refusedText, settleFiles, settleNotes, type ChangeNote, ownWords } from '../../src/renderer/workbench/monitor/changes-view.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { notesDisk, quits } from './notes-disk.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const now = new Date(2026, 11, 19, 15).getTime()
const min = 60_000
const main = '/Users/me/shop-web', tree = '/Users/me/shop-web/.burn-wt/coupon'
const file = (path: string, kind: ChangeFile['kind'] = 'edited', added?: number, removed?: number, more: Partial<ChangeFile> = {}): ChangeFile => ({ path, kind, ...added !== undefined && { added }, ...removed !== undefined && { removed }, ...more })
const same = (n: number, text: string, was = n): ChangeLine => ({ kind: 'same', text, was, now: n })
const added = (n: number, text: string): ChangeLine => ({ kind: 'added', text, now: n })
const removed = (n: number, text: string): ChangeLine => ({ kind: 'removed', text, was: n })
const priceText = (): ChangeText => ({ hunks: [[same(1, 'export function price(cart) {'), removed(2, '  return cart.total'), added(2, '  return cart.total - cart.coupon'), same(3, '}')], [same(40, '// 结尾', 39)]] })
const places = (): ChangePlace[] => [
  { id: main, main: true, branch: 'main', stamp: 's1', files: [file('.env', 'added', 2, 0, { secret: true }), file('src/cart/price.ts', 'edited', 1, 1), file('src/cart/coupon.ts', 'added', 30, 0), file('docs/old.md', 'deleted', 0, 12), file('src/cart/sum.ts', 'renamed', 0, 0, { from: 'src/cart/total.ts' })],
    commits: [{ sha: 'aaa111bbb222ccc3', title: '结算页加优惠券', at: now - 30 * min, files: [file('src/pay/page.tsx', 'edited', 8, 2)] }] },
  { id: tree, branch: 'coupon-ui', stamp: 's2', files: [file('src/ui/Coupon.tsx', 'added', 50, 0)], commits: [] },
]
const snapshot = (list = places()): ChangesSnapshot => ({ at: now, places: list })
const run = (id: string): DispatchRun => ({ id, agent: 'codex', role: 'write', model: 'gpt', title: '优惠券', dir: main, session: '', state: 'running', startedAt: now - 5 * min, lastAt: now, steps: [], files: 1 })
const group = (key: string, more: Partial<GroupInfo> = {}): GroupInfo => ({ key, name: key, dir: key === '网店' ? main : `/Users/me/${key}`, busy: false, waiting: false, ...more })

/** 假的后台：改动、文件内容和提交结果都能在测试里换。 */
function bridge(more: { chat?: Partial<GroupChat>; groups?: GroupInfo[] } = {}) {
  const groups = more.groups ?? [group('网店'), group('知识库')]
  const chats = new Map<string, GroupChat>(groups.map(item => [item.key, { key: item.key, messages: [], runs: [], outside: [], repo: true as const, tasks: [{ id: 't1', goal: '结算页支持优惠券', state: 'done' as const, steps: [], results: [], startedAt: now - 60 * min, lastAt: now - min }], ...item.key === '网店' && more.chat }]))
  const api = {
    chats, snap: snapshot() as ChangesSnapshot | null, texts: new Map<string, ChangeText | null>([[fileKey(main, 'src/cart/price.ts'), priceText()]]),
    result: undefined as CommitResult | undefined, said: 'ok' as GroupSay, list: groups,
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups: api.list })),
    openThing: vi.fn<DispatchBridge['openThing']>(async () => ({ state: 'failed' })), dropThing: vi.fn<DispatchBridge['dropThing']>(async () => true),
    /** 另开的事合回项目的结果，按顺序用，用完了算合回成功。 */
    merges: [] as MergeResult[],
    mergeThing: vi.fn<DispatchBridge['mergeThing']>(async () => api.merges.shift() ?? { state: 'ok', sha: 'mmm000' }),
    board: vi.fn<DispatchBridge['board']>(async () => ({ at: Date.now(), items: [] })),
    rules: vi.fn<DispatchBridge['rules']>(async () => []),
    decisions: vi.fn<DispatchBridge['decisions']>(async () => ({ at: Date.now(), items: [] })),
    recap: vi.fn<DispatchBridge['recap']>(async () => null),
    effect: vi.fn<DispatchBridge['effect']>(async () => null),
    chat: vi.fn<DispatchBridge['chat']>(async key => { const chat = chats.get(key); return chat ? { ...chat, messages: [...chat.messages] } : null }),
    say: vi.fn<DispatchBridge['say']>(async (key, text, _ask, _files, look) => { if (api.said === 'ok') chats.get(key)!.messages.push({ id: `m${chats.get(key)!.messages.length}`, at: Date.now(), from: 'me', kind: 'say', text, ...look && { look: true as const } }); return api.said }),
    attach: vi.fn<DispatchBridge['attach']>(async () => 'failed'), preview: vi.fn<DispatchBridge['preview']>(async () => null), openResult: vi.fn<DispatchBridge['openResult']>(async () => true),
    openFile: vi.fn<DispatchBridge['openFile']>(async () => true), discard: vi.fn<DispatchBridge['discard']>(async () => true), listen: vi.fn<DispatchBridge['listen']>(async () => 'failed'),
    stopListening: vi.fn<DispatchBridge['stopListening']>(async () => 'failed'), onHearing: vi.fn<DispatchBridge['onHearing']>(() => () => {}), halt: vi.fn<DispatchBridge['halt']>(async () => true),
    compact: vi.fn<DispatchBridge['compact']>(async () => 'ok'), roles: vi.fn<DispatchBridge['roles']>(async () => null), setRole: vi.fn<DispatchBridge['setRole']>(async () => null),
    detail: vi.fn<DispatchBridge['detail']>(async () => null), stop: vi.fn<DispatchBridge['stop']>(async () => 'stopped'),
    changes: vi.fn<DispatchBridge['changes']>(async () => api.snap),
    changeText: vi.fn<DispatchBridge['changeText']>(async (_key, place, path, commit) => { const id = fileKey(place, path, commit); return api.texts.has(id) ? api.texts.get(id)! : { hunks: [[added(1, `// ${path}`)]] } }),
    // 假的提交：没另外指定结果时，把这些文件从「还没提交」挪进一次新的提交。
    commitChanges: vi.fn<DispatchBridge['commitChanges']>(async (_key, place, paths, _stamp, text) => {
      if (api.result) return api.result
      api.snap = snapshot(api.snap!.places.map(item => item.id !== place ? item : { ...item, stamp: `${item.stamp}+`, files: item.files.filter(one => !paths.includes(one.path)), commits: [{ sha: 'new000', title: text, at: Date.now(), files: item.files.filter(one => paths.includes(one.path)) }, ...item.commits] }))
      return { state: 'ok', sha: 'new000' }
    }),
  }
  return api
}
type Api = ReturnType<typeof bridge>
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
const foreground = (on: boolean) => act(() => { document.documentElement.dataset.foreground = String(on); window.dispatchEvent(new Event('monitor-foreground')) })
const nav = () => within(screen.getByRole('navigation', { name: t('dispatch.groups') }))
const groupButton = (name: string) => nav().getAllByRole('button').find(button => button.querySelector('strong')?.textContent === name)!
/** 群页面里的一件事。 */
const block = (title: string) => within(screen.getByRole('region', { name: title }))
/** 整个项目的入口收在「更多」里：先点开再找。 */
const menu = () => { const more = screen.queryByRole('button', { name: t('dispatch.group.more') }); if (more?.getAttribute('aria-expanded') === 'false') fireEvent.click(more); return more && document.getElementById(more.getAttribute('aria-controls')!) }
const entry = () => { const box = menu(); return box && within(box).queryByRole('button', { name: t('dispatch.changes') }) }
const card = () => screen.getByRole('region', { name: t('dispatch.changes') })
const list = () => within(screen.getByRole('region', { name: t('dispatch.changes.list') }))
const body = () => within(screen.getByRole('region', { name: t('dispatch.changes.text') }))
const place = (name: string | RegExp) => within(list().getByRole('region', { name }))
const fileButton = (path: string, from = list()) => from.getAllByRole('button').find(button => button.title === path || button.title.endsWith(`→ ${path}`))!
const lineButton = (text: string) => body().getAllByRole('button').find(button => button.dataset.ln !== undefined && button.getAttribute('aria-label')!.endsWith(`：${text}`))!
const editor = () => body().getByRole('textbox', { name: t('dispatch.changes.note.label') }) as HTMLTextAreaElement
const sendButton = () => within(card()).getByRole('button', { name: new RegExp(`^(${t('dispatch.changes.send')}|${t('dispatch.changes.sending')})$`, 'u') }) as HTMLButtonElement
const commitButton = (from = place(t('dispatch.changes.place.main') + ' main')) => from.getByRole('button', { name: /^(提交 \d+ 个文件|正在提交…)$/u }) as HTMLButtonElement
const picks = (from = place(t('dispatch.changes.place.main') + ' main')) => from.getAllByRole('checkbox').filter(box => box.getAttribute('aria-label')?.startsWith('提交时带上')) as HTMLInputElement[]

/** 打开调度页、进「网店」群、点「看改动」。 */
async function open(api: Api, into = true) {
  const page = render(<DispatchPage bridge={api} initial={{ at: now, groups: [...api.chats.keys()].map(key => group(key)) }} t={t} />)
  await settle()
  fireEvent.click(groupButton('网店')); await settle()
  if (into) { fireEvent.click(entry()!); await settle() }
  return page
}
/** 在正在看的文件的某一行上写一条意见。 */
async function writeNote(line: string, text: string) {
  fireEvent.click(lineButton(line))
  fireEvent.change(editor(), { target: { value: text } })
  fireEvent.click(body().getByRole('button', { name: t('dispatch.changes.note.save') }))
  await settle()
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(now); resetDispatchMemory() })
afterEach(() => { cleanup(); delete document.documentElement.dataset.foreground; vi.useRealTimers() })

it('入口只在群的文件夹是 Git 仓库时出现；点开占聊天的位置，群清单还在，返回和 Esc 都回到聊天，草稿不丢', async () => {
  const api = bridge()
  api.chats.set('知识库', { ...api.chats.get('知识库')!, repo: undefined })
  await open(api, false)
  fireEvent.click(groupButton('知识库')); await settle()
  expect(entry()).toBeNull()
  fireEvent.click(groupButton('网店')); await settle()
  fireEvent.change(screen.getByRole('textbox', { name: t('dispatch.say.label') }), { target: { value: '写到一半的话' } })
  fireEvent.click(entry()!); await settle()
  expect(card()).toBeTruthy()
  expect(screen.queryByRole('textbox', { name: t('dispatch.say.label') })).toBeNull()
  expect(groupButton('网店').getAttribute('aria-current')).toBe('true')
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.back') })); await settle()
  expect((screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement).value).toBe('写到一半的话')
  fireEvent.click(entry()!); await settle()
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
  expect((screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement).value).toBe('写到一半的话')
})

it('换页再回来还停在看改动，选中的文件、勾选和意见都在', async () => {
  const api = bridge()
  const page = await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  fireEvent.click(picks()[2]!)
  page.unmount()
  render(<DispatchPage bridge={api} initial={{ at: now, groups: [group('网店'), group('知识库')] }} t={t} />)
  await settle()
  expect(fileButton('src/cart/price.ts').getAttribute('aria-current')).toBe('true')
  expect(body().getByText('优惠券不能减成负数')).toBeTruthy()
  // 写了意见的 price.ts 默认不勾。
  expect(picks().map(box => box.checked)).toEqual([false, false, false, true, true])
})

it('清单按文件夹分组：主文件夹和各分支；每组先还没提交的文件，再已提交的各次提交，点开看文件', async () => {
  const api = bridge()
  await open(api)
  const regions = list().getAllByRole('region').map(item => item.getAttribute('aria-label'))
  expect(regions).toEqual(['主文件夹 main', '分支 coupon-ui coupon'])
  const first = place('主文件夹 main')
  const row = fileButton('src/cart/price.ts', first)
  expect(row.textContent).toContain('修改'); expect(row.textContent).toContain('price.ts'); expect(row.textContent).toContain('src/cart')
  expect(within(row).getByRole('img', { name: '加 1 行，减 1 行' }).textContent).toBe('+1−1')
  expect(fileButton('src/cart/coupon.ts', first).textContent).toContain('新增')
  expect(fileButton('docs/old.md', first).textContent).toContain('删除')
  const renamed = fileButton('src/cart/sum.ts', first)
  expect(renamed.textContent).toContain('改名'); expect(renamed.textContent).toContain('原名 src/cart/total.ts')
  // 已提交的排在还没提交的后面，先收着。
  const headings = first.getAllByRole('heading', { level: 4 }).map(item => item.textContent)
  expect(headings[0]).toContain('还没提交'); expect(headings[1]).toContain('已提交')
  const commit = first.getByRole('button', { name: /结算页加优惠券/u })
  expect(commit.textContent).toContain('14:30'); expect(commit.textContent).toContain('1 个文件')
  expect(commit.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(commit)
  fireEvent.click(fileButton('src/pay/page.tsx', first)); await settle()
  expect(api.changeText).toHaveBeenLastCalledWith('网店', main, 'src/pay/page.tsx', 'aaa111bbb222ccc3')
  // 已提交的文件不能勾。
  expect(picks(first)).toHaveLength(5)
})

it('文件多时写明只列了前多少个，并且只会提交列出来并勾上的；几百个文件照样都在清单里', async () => {
  const api = bridge()
  const many = Array.from({ length: 500 }, (_, n) => file(`src/p/f${n}.ts`, 'edited', 1, 0))
  api.snap = snapshot([{ id: main, main: true, branch: 'main', stamp: 's', files: many, total: 620, commits: [] }])
  await open(api)
  expect(picks()).toHaveLength(500)
  expect(place('主文件夹 main').getByRole('note').textContent).toBe('一共改了 620 个文件，这里只列了前 500 个。只会提交列出来并且勾上的文件。')
  expect(commitButton().textContent).toBe('提交 500 个文件')
})

it('点文件看具体改动：两个行号，加的减的各带加号减号；段和段之间写明省略了', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  const rows = body().getAllByRole('button').filter(button => button.dataset.ln !== undefined).map(button => [...button.children].map(cell => cell.textContent))
  expect(rows).toEqual([['1', '1', ''], ['2', '', '−'], ['', '2', '+'], ['3', '3', ''], ['39', '40', '']])
  expect(lineButton('return cart.total').getAttribute('aria-label')).toBe('删掉的一行，原来是第 2 行，写意见：return cart.total')
  expect(lineButton('return cart.total - cart.coupon').closest('[data-kind]')!.getAttribute('data-kind')).toBe('added')
  expect(body().getByText(t('dispatch.changes.gap'))).toBeTruthy()
  // 原文上了色会拆成几段，合起来一个字不差（缩进也在）。
  expect(lineButton('return cart.total - cart.coupon').nextElementSibling!.textContent).toBe('  return cart.total - cart.coupon')
})

it('图片等不是文字的、太大的、只带了前面一部分的、已经不在改动里的，各有一句大白话', async () => {
  const api = bridge()
  api.texts.set(fileKey(main, 'src/cart/coupon.ts'), { hunks: [], state: 'binary' })
  api.texts.set(fileKey(main, 'docs/old.md'), { hunks: [], state: 'large' })
  api.texts.set(fileKey(main, 'src/cart/sum.ts'), { hunks: [[added(1, 'a')]], state: 'cut' })
  api.texts.set(fileKey(main, '.env'), null)
  await open(api)
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  expect(body().getByText(t('dispatch.changes.text.binary'))).toBeTruthy()
  fireEvent.click(fileButton('docs/old.md')); await settle()
  expect(body().getByText(t('dispatch.changes.text.large'))).toBeTruthy()
  fireEvent.click(fileButton('src/cart/sum.ts')); await settle()
  expect(body().getByRole('note').textContent).toBe(t('dispatch.changes.text.cut', { n: maxChangeLines }))
  fireEvent.click(fileButton('.env')); await settle()
  expect(body().getByText(t('dispatch.changes.text.gone'))).toBeTruthy()
})

it('写意见、写提交说明时，输入法选词按 Esc 只取消候选，不收起编辑框、不退回群聊', async () => {
  await open(bridge())
  fireEvent.click(body().getAllByRole('button').find(button => button.dataset.ln !== undefined)!)
  fireEvent.change(editor(), { target: { value: '改成' } })
  fireEvent.keyDown(editor(), { key: 'Escape', isComposing: true }); await settle()
  expect(editor().value).toBe('改成')
  const said = list().getAllByRole('textbox')[0]!
  fireEvent.keyDown(said, { key: 'Escape', isComposing: true }); await settle()
  expect(card()).toBeTruthy()
})
it('在某一行上点一下就能写意见，可改可删；也能对整个文件写；键盘上下键换行、回车记下、Esc 只收起编辑框', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  expect(body().getByText('优惠券不能减成负数')).toBeTruthy()
  expect(within(card()).getByRole('button', { name: '1 条意见' })).toBeTruthy()
  // 清单里这个文件标上有几条意见。
  expect(within(fileButton('src/cart/price.ts')).getByRole('img', { name: '1 条意见' })).toBeTruthy()
  // 改。
  fireEvent.click(body().getByRole('button', { name: '改这条意见：优惠券不能减成负数' }))
  expect(editor().value).toBe('优惠券不能减成负数')
  fireEvent.change(editor(), { target: { value: '优惠券最多减到 0' } })
  fireEvent.keyDown(editor(), { key: 'Enter' }); await settle()
  expect(body().getByText('优惠券最多减到 0')).toBeTruthy()
  expect(pendingNotes('网店')).toHaveLength(1)
  // 键盘：整段改动只有一个 Tab 位，上下键换行，回车（按钮的点击）打开编辑框；输入法选词的回车不记。
  const first = lineButton('export function price(cart) {')
  expect(body().getAllByRole('button').filter(button => button.dataset.ln !== undefined && button.tabIndex === 0)).toEqual([lineButton('return cart.total - cart.coupon')])
  first.focus()
  fireEvent.keyDown(first, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(lineButton('return cart.total'))
  fireEvent.click(document.activeElement!)
  fireEvent.change(editor(), { target: { value: '这行为什么删' } })
  fireEvent.keyDown(editor(), { key: 'Enter', keyCode: 229 })
  expect(pendingNotes('网店')).toHaveLength(1)
  // Esc 只收起编辑框，没写完的这条不记，页面还在看改动。
  fireEvent.keyDown(editor(), { key: 'Escape' }); await settle()
  expect(screen.getByRole('region', { name: t('dispatch.changes') })).toBeTruthy()
  expect(body().queryByRole('textbox')).toBeNull()
  expect(pendingNotes('网店')).toHaveLength(1)
  // 对整个文件写。
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.note.file') }))
  fireEvent.change(editor(), { target: { value: '这个文件补上测试' } })
  fireEvent.keyDown(editor(), { key: 'Enter' }); await settle()
  expect(pendingNotes('网店').map(note => [note.line?.now, note.text])).toEqual([[2, '优惠券最多减到 0'], [undefined, '这个文件补上测试']])
  // 删。
  fireEvent.click(body().getByRole('button', { name: '删掉这条意见：优惠券最多减到 0' })); await settle()
  expect(within(card()).getByRole('button', { name: '1 条意见' })).toBeTruthy()
  expect(body().queryByText('优惠券最多减到 0')).toBeNull()
})

it('没发出去的意见按群记着，切群再回来还在，别的群看不到', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  fireEvent.click(groupButton('知识库')); await settle()
  api.snap = snapshot([{ id: '/Users/me/知识库', main: true, branch: 'main', stamp: 'k', files: [file('a.md')], commits: [] }])
  fireEvent.click(entry()!); await settle()
  expect(within(card()).queryByRole('button', { name: /条意见$/u })).toBeNull()
  expect(sendButton().disabled).toBe(true)
  api.snap = snapshot()
  fireEvent.click(groupButton('网店')); await settle()
  fireEvent.click(entry()!); await settle()
  expect(within(card()).getByRole('button', { name: '1 条意见' })).toBeTruthy()
  expect(body().getByText('优惠券不能减成负数')).toBeTruthy()
})

it('发回去改：全部意见拼成一段话，以「动手做」发到这个群；发成功清空意见、回到群聊，输入框里的草稿不动', async () => {
  const api = bridge()
  await open(api, false)
  fireEvent.change(screen.getByRole('textbox', { name: t('dispatch.say.label') }), { target: { value: '草稿' } })
  fireEvent.click(entry()!); await settle()
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  fireEvent.click(place('主文件夹 main').getByRole('button', { name: /结算页加优惠券/u }))
  fireEvent.click(fileButton('src/pay/page.tsx')); await settle()
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.note.file') }))
  fireEvent.change(editor(), { target: { value: '按钮文字太长' } })
  fireEvent.keyDown(editor(), { key: 'Enter' }); await settle()
  // 底下点开能看到全部意见。
  fireEvent.click(within(card()).getByRole('button', { name: '2 条意见' }))
  expect(within(within(card()).getByRole('list', { name: '2 条意见' })).getAllByRole('listitem').map(item => item.querySelector('p')!.textContent)).toEqual(['优惠券不能减成负数', '按钮文字太长'])
  fireEvent.click(sendButton()); await settle()
  expect(api.say).toHaveBeenCalledTimes(1)
  const [key, text, ask, files, look] = api.say.mock.calls[0]!
  expect([key, ask, files, look]).toEqual(['网店', undefined, undefined, false])
  expect(text).toBe([
    '我看了改动，有 2 条意见，请照着改：',
    `1. 主文件夹 ${main}（分支 main），还没提交的改动，src/cart/price.ts，第 2 行\n   原文：return cart.total - cart.coupon\n   意见：优惠券不能减成负数`,
    `2. 主文件夹 ${main}（分支 main），已提交「结算页加优惠券」（aaa111bbb222），src/pay/page.tsx，整个文件\n   意见：按钮文字太长`,
  ].join('\n\n'))
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
  expect((screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement).value).toBe('草稿')
  expect(screen.getByRole('region', { name: '网店' }).textContent).toContain('优惠券不能减成负数')
  expect(pendingNotes('网店')).toEqual([])
})

it('没发出去时意见都留着，写明原因；意见加起来超过一句话的上限，发之前就告诉他，按钮不能点', async () => {
  const api = bridge()
  api.said = 'signed-out'
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  fireEvent.click(sendButton()); await settle()
  expect(within(card()).getByRole('alert').textContent).toBe(`${t('dispatch.say.signed-out')}意见都还留着。`)
  expect(pendingNotes('网店')).toHaveLength(1)
  expect(body().getByText('优惠券不能减成负数')).toBeTruthy()
  // 再写一条很长的：超了。
  await writeNote('return cart.total', '长'.repeat(maxGroupText))
  const alert = within(card()).getByRole('alert').textContent!
  expect(alert).toContain(`一次最多发 ${maxGroupText} 字`)
  expect(sendButton().disabled).toBe(true)
  fireEvent.click(sendButton()); await settle()
  expect(api.say).toHaveBeenCalledTimes(1)
})

it('拼意见的话：文件夹和分支、哪次提交或还没提交、文件、行号、那一行原文、意见都写上；删掉的行写改之前的行号；过长的原文截短', () => {
  const note = (more: Partial<ChangeNote>): ChangeNote => ({ id: 'n', place: tree, branch: 'coupon-ui', path: 'a.ts', text: '改一下', ...more })
  const text = notesText([
    note({ line: removed(8, '  旧的一行  ') }),
    note({ place: '/x/detached', branch: undefined, line: added(3, 'y'.repeat(400)), stale: 'line' }),
    note({ main: true, place: main, branch: 'main', stale: 'file' }),
  ], t)
  expect(text).toContain(`1. 另一份文件夹 ${tree}（分支 coupon-ui），还没提交的改动，a.ts，原第 8 行（已删掉）\n   原文：旧的一行\n   意见：改一下`)
  expect(text).toContain(`2. 另一份文件夹 /x/detached，还没提交的改动，a.ts，第 3 行（写意见之后这一行又变过）\n   原文：${'y'.repeat(300)}…\n`)
  expect(text).toContain(`3. 主文件夹 ${main}（分支 main），还没提交的改动，a.ts，整个文件（写意见之后这个文件已经不在改动里）\n   意见：改一下`)
  expect(notesTooLong(text)).toBe(false)
  expect(notesTooLong(notesText([note({ text: '长'.repeat(maxGroupText) })], t))).toBe(true)
  // 检查没过时发回去的话：再长也不超过一句话的上限，留的是最后一段。
  const refused = refusedText({ id: main, main: true, branch: 'main' }, `${'x'.repeat(maxGroupText)}最后一句`, t)
  expect(refused.length).toBeLessThanOrEqual(maxGroupText)
  expect(refused.endsWith('最后一句')).toBe(true)
  expect(refused).toContain(`位置：主文件夹 ${main}（分支 main）`)
})

it('核对意见：行没变的照旧，整行只是挪了位置就跟过去，找不到的标「这行已经变了」，文件不在了也留着意见', () => {
  const id = fileKey(main, 'a.ts')
  const notes: ChangeNote[] = [
    { id: '1', place: main, path: 'a.ts', line: added(2, 'keep'), text: '甲' },
    { id: '2', place: main, path: 'a.ts', line: added(5, 'moved'), text: '乙' },
    { id: '3', place: main, path: 'a.ts', line: added(9, 'gone'), text: '丙' },
    { id: '4', place: main, path: 'b.ts', line: added(1, 'other'), text: '丁' },
  ]
  const text: ChangeText = { hunks: [[added(2, 'keep'), added(7, 'moved'), added(9, 'new')]] }
  const before: ChangeText = { hunks: [[added(2, 'keep'), added(5, 'moved'), added(9, 'gone')]] }
  const next = settleNotes(notes, id, text, before)
  expect(next.map(note => [note.line?.now, note.stale])).toEqual([[2, undefined], [7, undefined], [9, 'line'], [1, undefined]])
  expect(settleNotes(next, id, text, text)).toBe(next)
  // 那一行又回来了，标记去掉。
  expect(settleNotes(next, id, { hunks: [[added(2, 'keep'), added(7, 'moved'), added(9, 'gone')]] })[2]!.stale).toBeUndefined()
  expect(settleNotes(notes, id, null).map(note => note.stale)).toEqual(['file', 'file', 'file', undefined])
  // 清单读回来：文件不在了的标上；没列全的文件夹判断不了，不标。
  const snap = (files: ChangeFile[], total?: number): ChangesSnapshot => snapshot([{ id: main, main: true, stamp: 's', files, ...total !== undefined && { total }, commits: [] }])
  expect(settleFiles(notes, snap([file('a.ts')])).map(note => note.stale)).toEqual([undefined, undefined, undefined, 'file'])
  expect(settleFiles(notes, snap([file('a.ts')], 900))).toBe(notes)
})

it('提交：默认全勾，像存密码的不勾并说明为什么；说明默认是现在这件事的目标；点了直接提交，清单马上更新', async () => {
  const api = bridge()
  await open(api)
  const first = place('主文件夹 main')
  expect(picks().map(box => box.checked)).toEqual([false, true, true, true, true])
  expect(first.getByText(t('dispatch.changes.commit.secretWhy'))).toBeTruthy()
  expect(document.getElementById(picks()[0]!.getAttribute('aria-describedby')!)!.textContent).toBe(t('dispatch.changes.commit.secretWhy'))
  expect(fileButton('.env', first).textContent).toContain('可能有密码')
  const say = first.getByRole('textbox', { name: t('dispatch.changes.commit.label') }) as HTMLTextAreaElement
  expect(say.value).toBe('结算页支持优惠券')
  expect(first.getByText(t('dispatch.changes.commit.local'))).toBeTruthy()
  // 去掉一个、改说明。
  fireEvent.click(picks()[3]!)
  fireEvent.change(say, { target: { value: '  优惠券第一版  ' } })
  expect(commitButton().textContent).toBe('提交 3 个文件')
  fireEvent.click(commitButton()); await settle()
  expect(api.commitChanges).toHaveBeenCalledTimes(1)
  expect(api.commitChanges).toHaveBeenLastCalledWith('网店', main, ['src/cart/price.ts', 'src/cart/coupon.ts', 'src/cart/sum.ts'], 's1', '优惠券第一版')
  expect(screen.queryByRole('alertdialog')).toBeNull()
  // 提交完马上重读：提交掉的不在「还没提交」里了，多了一次提交。
  expect(api.changes).toHaveBeenCalledTimes(2)
  expect(place('主文件夹 main').getByRole('status').textContent).toBe(t('dispatch.changes.commit.ok'))
  expect(picks().map(box => box.getAttribute('aria-label'))).toEqual(['提交时带上 .env', '提交时带上 docs/old.md'])
  expect(place('主文件夹 main').getByRole('button', { name: /优惠券第一版/u })).toBeTruthy()
  // 下一批从默认开始：说明回到目标，像存密码的仍然不勾。
  expect((place('主文件夹 main').getByRole('textbox', { name: t('dispatch.changes.commit.label') }) as HTMLTextAreaElement).value).toBe('结算页支持优惠券')
  expect(picks().map(box => box.checked)).toEqual([false, true])
})

it('全选只勾普通文件，像存密码的要自己勾；一个都没勾或没写说明时不能提交并写明原因', async () => {
  const api = bridge()
  await open(api)
  const first = () => place('主文件夹 main')
  const all = () => first().getByRole('checkbox', { name: t('dispatch.changes.commit.all') }) as HTMLInputElement
  expect(all().checked).toBe(true)
  fireEvent.click(all())
  expect(picks().every(box => !box.checked)).toBe(true)
  expect(commitButton().disabled).toBe(true)
  expect(first().getByText(t('dispatch.changes.commit.noFiles'))).toBeTruthy()
  fireEvent.click(all())
  expect(picks().map(box => box.checked)).toEqual([false, true, true, true, true])
  fireEvent.click(picks()[0]!)
  expect(commitButton().textContent).toBe('提交 5 个文件')
  fireEvent.change(first().getByRole('textbox', { name: t('dispatch.changes.commit.label') }), { target: { value: '  ' } })
  expect(commitButton().disabled).toBe(true)
  expect(first().getByText(t('dispatch.changes.commit.noText'))).toBeTruthy()
})

it('提交的每种结果都有一句大白话；看过以后又变了的自动重读，请他再看一眼', async () => {
  const api = bridge()
  await open(api)
  const outcome = () => place('主文件夹 main').getByRole('alert')
  api.result = { state: 'changed' }
  api.snap = snapshot(places().map(item => item.main ? { ...item, stamp: 's1b', files: [...item.files, file('src/new.ts', 'added', 3, 0)] } : item))
  fireEvent.click(commitButton()); await settle()
  expect(outcome().textContent).toBe(t('dispatch.changes.commit.changed'))
  expect(api.changes).toHaveBeenCalledTimes(2)
  expect(fileButton('src/new.ts')).toBeTruthy()
  for (const state of ['busy', 'locked', 'identity', 'empty', 'failed'] as const) {
    api.result = { state }
    fireEvent.click(commitButton()); await settle()
    expect(outcome().textContent).toBe(t(`dispatch.changes.commit.${state}`))
  }
  api.result = { state: 'together', paths: ['子/甲'] }
  fireEvent.click(commitButton()); await settle()
  expect(outcome().textContent).toBe(t('dispatch.changes.commit.together') + '子/甲')
  // 再提交用的是重读后的那一刻。
  expect(api.commitChanges.mock.calls.at(-1)![3]).toBe('s1b')
  expect(api.changes).toHaveBeenCalledTimes(2)
  // 后台出错也算没提交成。
  api.commitChanges.mockRejectedValueOnce(new Error('ipc'))
  fireEvent.click(commitButton()); await settle()
  expect(outcome().textContent).toBe(t('dispatch.changes.commit.failed'))
})

it('项目自己的检查没通过：显示它说的话，「让他们修」把原因发回群里；没发出去时写明原因', async () => {
  const api = bridge()
  api.result = { state: 'refused', detail: 'error TS2322: 类型不对\n检查没通过' }
  await open(api)
  fireEvent.click(commitButton()); await settle()
  const box = within(place('主文件夹 main').getByRole('alert'))
  expect(box.getByText(t('dispatch.changes.commit.refused'))).toBeTruthy()
  expect(box.getByText(/error TS2322: 类型不对/u).tagName).toBe('PRE')
  api.said = 'failed'
  fireEvent.click(box.getByRole('button', { name: t('dispatch.changes.commit.fix') })); await settle()
  expect(place('主文件夹 main').getByText(t('dispatch.say.failed'))).toBeTruthy()
  api.said = 'ok'
  fireEvent.click(within(place('主文件夹 main').getByRole('alert')).getByRole('button', { name: t('dispatch.changes.commit.fix') })); await settle()
  const [key, text, , , look] = api.say.mock.calls.at(-1)!
  expect([key, look]).toEqual(['网店', false])
  expect(text).toBe(`我点了提交，自动检查没通过，请修好后告诉我。\n位置：主文件夹 ${main}（分支 main）\n最后一段报错：\nerror TS2322: 类型不对\n检查没通过`)
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
})

it('有人在干活时提交按钮不能点并写明原因；活做完自动重读一次，按钮恢复', async () => {
  const api = bridge({ chat: { runs: [run('codex-worker/a')] } })
  await open(api)
  expect(commitButton().disabled).toBe(true)
  expect(place('主文件夹 main').getByText(t('dispatch.changes.commit.working'))).toBeTruthy()
  fireEvent.click(commitButton())
  expect(api.commitChanges).not.toHaveBeenCalled()
  expect(api.changes).toHaveBeenCalledTimes(1)
  // 活做完了：聊天那边读到没人在干，这里自己重读一次。
  api.chats.set('网店', { ...api.chats.get('网店')!, runs: [] })
  await tick(2_000)
  expect(api.changes).toHaveBeenCalledTimes(2)
  expect(commitButton().disabled).toBe(false)
})

it('只在打开、窗口回到前面、点刷新时读，不定时读；刷新后选中的文件、勾选和意见都在，意见所在的行变了就标出来', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  await writeNote('return cart.total', '这行为什么删')
  fireEvent.click(picks()[2]!)
  expect(api.changes).toHaveBeenCalledTimes(1)
  await tick(30_000)
  expect(api.changes).toHaveBeenCalledTimes(1)
  // 窗口不在前面时不读，回来读一次。
  await foreground(false)
  await tick(10_000)
  expect(api.changes).toHaveBeenCalledTimes(1)
  // 这期间文件又被改了：加的那一行换了写法，删的那一行往下挪了一行。
  api.texts.set(fileKey(main, 'src/cart/price.ts'), { hunks: [[same(1, 'export function price(cart) {'), same(2, '  // 说明'), removed(3, '  return cart.total'), added(3, '  return Math.max(0, cart.total - cart.coupon)'), same(4, '}')]] })
  await foreground(true); await settle()
  expect(api.changes).toHaveBeenCalledTimes(2)
  expect(fileButton('src/cart/price.ts').getAttribute('aria-current')).toBe('true')
  expect(picks().map(box => box.checked)).toEqual([false, false, false, true, true])
  expect(pendingNotes('网店').map(note => [note.text, note.line?.was ?? note.line?.now, note.stale])).toEqual([['优惠券不能减成负数', 2, 'line'], ['这行为什么删', 3, undefined]])
  const stale = body().getByText('优惠券不能减成负数').closest('[data-note]')!
  expect(stale.textContent).toContain('这行已经变了'); expect(stale.textContent).toContain('return cart.total - cart.coupon')
  expect(lineButton('return cart.total').closest('[data-noted]')).toBeTruthy()
  // 刷新按钮。
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(api.changes).toHaveBeenCalledTimes(3)
  expect(within(card()).getByRole('button', { name: '2 条意见' })).toBeTruthy()
  // 文件已经不在改动里：意见仍留着并标明。
  api.snap = snapshot(places().map(item => item.main ? { ...item, files: item.files.filter(one => one.path !== 'src/cart/price.ts') } : item))
  api.texts.set(fileKey(main, 'src/cart/price.ts'), null)
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(pendingNotes('网店').map(note => note.stale)).toEqual(['file', 'file'])
  fireEvent.click(within(card()).getByRole('button', { name: '2 条意见' }))
  expect(within(card()).getByRole('list', { name: '2 条意见' }).textContent).toContain('已不在改动里')
})

it('读取中、没有任何改动、读不出来，三种样子；读不出来可以再读一次', async () => {
  const api = bridge()
  let done: (value: ChangesSnapshot | null) => void = () => {}
  api.changes.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await open(api)
  expect(within(card()).getByRole('status').textContent).toBe(t('dispatch.changes.loading'))
  await act(async () => { done(null) })
  const failed = within(card()).getByRole('alert')
  expect(failed.textContent).toContain(t('dispatch.changes.failed.title')); expect(failed.textContent).toContain(t('dispatch.changes.failed.body'))
  api.snap = snapshot([{ id: main, main: true, branch: 'main', stamp: 's', files: [], commits: [] }])
  fireEvent.click(within(failed).getByRole('button', { name: t('dispatch.changes.retry') })); await settle()
  expect(within(card()).getByText(t('dispatch.changes.empty.title'))).toBeTruthy()
  expect(within(card()).getByText(t('dispatch.changes.empty.body'))).toBeTruthy()
  expect(within(card()).queryByRole('button', { name: /^提交/u })).toBeNull()
  // 后台出错也当读不出来。
  api.changes.mockRejectedValueOnce(new Error('ipc'))
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(within(card()).getByRole('alert').textContent).toContain(t('dispatch.changes.failed.title'))
})

// ——— 审查退回的几条：每条一个改之前会失败的测试 ———

it('像存密码的文件上的意见只发路径、行号和意见，不发那一行原文；文件后来离开清单也不漏', async () => {
  const api = bridge()
  api.texts.set(fileKey(main, '.env'), { hunks: [[added(1, 'DB_PASSWORD=hunter2')]] })
  await open(api)
  fireEvent.click(fileButton('.env')); await settle()
  await writeNote('DB_PASSWORD=hunter2', '删掉这一行')
  expect(pendingNotes('网店')[0]!.secret).toBe(true)
  // 文件离开清单以后，标记还在。
  api.snap = snapshot(places().map(item => item.main ? { ...item, files: item.files.filter(one => one.path !== '.env') } : item))
  api.texts.set(fileKey(main, '.env'), null)
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(pendingNotes('网店').map(note => [note.secret, note.stale])).toEqual([[true, 'file']])
  fireEvent.click(sendButton()); await settle()
  const text = api.say.mock.calls[0]![1]
  expect(text).not.toContain('hunter2')
  expect(text).toContain('.env，第 1 行（写意见之后这个文件已经不在改动里）\n   意见：删掉这一行')
  // 清单后来才标出它像存密码的，意见也跟着记上。
  const note: ChangeNote = { id: 'n', place: main, path: 'k.pem', line: added(1, 'KEY'), text: '改' }
  const marked = settleFiles([note], snapshot([{ id: main, main: true, stamp: 's', files: [file('k.pem', 'added', 1, 0, { secret: true })], commits: [] }]))
  expect(marked[0]!.secret).toBe(true)
  expect(notesText(marked, t)).not.toContain('KEY')
})

it('改到一半还没记下的意见：「发回去改」不能点并写明原因，记下以后发的是新写的', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '改成 2')
  fireEvent.click(body().getByRole('button', { name: '改这条意见：改成 2' }))
  fireEvent.change(editor(), { target: { value: '改成 3' } })
  expect(sendButton().disabled).toBe(true)
  const why = document.getElementById(sendButton().getAttribute('aria-describedby')!)!
  expect(why.textContent).toContain(t('dispatch.changes.draft')); expect(why.textContent).toContain('price.ts')
  fireEvent.click(sendButton()); await settle()
  expect(api.say).not.toHaveBeenCalled()
  // 改回原样就不算没记下的。
  fireEvent.change(editor(), { target: { value: '改成 2' } })
  expect(sendButton().disabled).toBe(false)
  fireEvent.change(editor(), { target: { value: '改成 3' } })
  fireEvent.keyDown(editor(), { key: 'Enter' }); await settle()
  fireEvent.click(sendButton()); await settle()
  expect(api.say.mock.calls[0]![1]).toContain('意见：改成 3')
})

it('写意见写到一半时刷新，那一行换成了别的代码：草稿留着并标明这行已经变了，记下时按原来那一行', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  fireEvent.click(lineButton('return cart.total - cart.coupon'))
  fireEvent.change(editor(), { target: { value: '不能减成负数' } })
  // 同一个行号上换成了另一段代码。
  api.texts.set(fileKey(main, 'src/cart/price.ts'), { hunks: [[same(1, 'export function price(cart) {'), added(2, '  return applyAll(cart)'), same(3, '}')]] })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(editor().value).toBe('不能减成负数')
  const draft = editor().closest('[data-draft]')!
  expect(draft.textContent).toContain(t('dispatch.changes.draft.stale')); expect(draft.textContent).toContain('return cart.total - cart.coupon')
  // 不在新那一行下面。
  expect(lineButton('return applyAll(cart)').closest('div')!.parentElement!.querySelector('textarea')).toBeNull()
  fireEvent.keyDown(editor(), { key: 'Enter' }); await settle()
  expect(pendingNotes('网店').map(note => [note.line?.text, note.stale, note.text])).toEqual([['  return cart.total - cart.coupon', 'line', '不能减成负数']])
  expect(notesText(pendingNotes('网店'), t)).not.toContain('applyAll')
})

it('有重复代码时意见不乱挪：旧内容和新内容里都只有一处、目标行没有别的意见才跟过去，拿不准就标「这行已经变了」', () => {
  const id = fileKey(main, 'a.ts')
  const note = (id: string, line: ChangeLine, text: string): ChangeNote => ({ id, place: main, path: 'a.ts', line, text })
  // 第 2、8 行都是 return false，各有一条相反的意见；第 2 行被改掉后，新内容里只剩第 8 行。
  const before: ChangeText = { hunks: [[added(2, '  return false'), added(8, '  return false')]] }
  const after: ChangeText = { hunks: [[added(2, '  return true'), added(8, '  return false')]] }
  const settled = settleNotes([note('1', added(2, '  return false'), '这里应该是 true'), note('2', added(8, '  return false'), '这里保持 false')], id, after, before)
  expect(settled.map(item => [item.line!.now, item.stale])).toEqual([[2, 'line'], [8, undefined]])
  // 旧内容里只有一处，但新内容里目标行已经有别的意见。
  const moved: ChangeText = { hunks: [[added(5, 'x'), added(6, 'y')]] }
  expect(settleNotes([note('1', added(2, 'x'), '甲'), note('2', added(3, 'x'), '乙')], id, moved, { hunks: [[added(2, 'x'), added(3, 'x')]] }).map(item => item.stale)).toEqual(['line', 'line'])
  // 不知道上一次的内容，也不挪。
  expect(settleNotes([note('1', added(2, 'x'), '甲')], id, moved)[0]!.stale).toBe('line')
  // 两边都只有一处：跟过去。
  expect(settleNotes([note('1', added(2, 'x'), '甲')], id, moved, { hunks: [[added(2, 'x')]] }).map(item => [item.line!.now, item.stale])).toEqual([[5, undefined]])
})

it('正在看的历史提交离开了清单：仍按那次提交的编号和标题写意见、发出去，不变成「还没提交」', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(place('主文件夹 main').getByRole('button', { name: /结算页加优惠券/u }))
  fireEvent.click(fileButton('src/pay/page.tsx')); await settle()
  // 那次提交排到清单外面去了。
  api.snap = snapshot(places().map(item => item.main ? { ...item, commits: [] } : item))
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(within(card()).getByText(/已提交「结算页加优惠券」/u)).toBeTruthy()
  await writeNote('// src/pay/page.tsx', '按钮文字太长')
  expect(pendingNotes('网店').map(note => [note.commit, note.stale])).toEqual([[{ sha: 'aaa111bbb222ccc3', title: '结算页加优惠券' }, undefined]])
  // 再刷新一次，意见也不会被标成文件不在了。
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  fireEvent.click(sendButton()); await settle()
  expect(api.say.mock.calls[0]![1]).toContain('已提交「结算页加优惠券」（aaa111bbb222），src/pay/page.tsx，第 1 行')
  expect(api.say.mock.calls[0]![1]).not.toContain('还没提交的改动')
})

it('提交结果只算在提交时的分支上：文件夹换了分支就清掉，不会把旧分支的报错发给新分支', async () => {
  const api = bridge()
  api.result = { state: 'refused', detail: '分支 main 上的检查没过' }
  await open(api)
  fireEvent.click(commitButton()); await settle()
  expect(place('主文件夹 main').getByRole('alert').textContent).toContain('分支 main 上的检查没过')
  // 同一个文件夹换到了另一个分支。
  api.snap = snapshot(places().map(item => item.main ? { ...item, branch: 'other', stamp: 's9' } : item))
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(place('主文件夹 other').queryByRole('alert')).toBeNull()
  expect(place('主文件夹 other').queryByRole('button', { name: t('dispatch.changes.commit.fix') })).toBeNull()
  expect(api.say).not.toHaveBeenCalled()
})

it('正在发的时候退出再进来仍是发送中，不能再发一次；发成功后按编号清掉发出去的，期间新写的留着', async () => {
  const api = bridge()
  let done: (value: GroupSay) => void = () => {}
  api.say.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '第一条')
  fireEvent.click(sendButton()); await settle()
  // 退回群聊再进来。
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  fireEvent.click(entry()!); await settle()
  expect(sendButton().disabled).toBe(true)
  expect(sendButton().textContent).toBe(t('dispatch.changes.sending'))
  fireEvent.click(sendButton()); await settle()
  expect(api.say).toHaveBeenCalledTimes(1)
  // 等结果期间刷新（意见被核对过一遍），又写了一条新的。
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  await writeNote('return cart.total', '第二条')
  await act(async () => { done('ok') }); await settle()
  expect(pendingNotes('网店').map(note => note.text)).toEqual(['第二条'])
  expect(sendButton().disabled).toBe(false)
  expect(sendButton().textContent).toBe(t('dispatch.changes.send'))
})

it('正在提交的时候退出再进来仍是提交中，不能再点一次；结果回来以后这一页照样更新', async () => {
  const api = bridge()
  let done: (value: CommitResult) => void = () => {}
  api.commitChanges.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  await open(api)
  fireEvent.click(commitButton()); await settle()
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  fireEvent.click(entry()!); await settle()
  expect(commitButton().disabled).toBe(true)
  expect(commitButton().textContent).toBe(t('dispatch.changes.commit.going'))
  fireEvent.click(commitButton()); await settle()
  expect(api.commitChanges).toHaveBeenCalledTimes(1)
  await act(async () => { done({ state: 'failed' }) }); await settle()
  expect(place('主文件夹 main').getByRole('alert').textContent).toBe(t('dispatch.changes.commit.failed'))
  expect(commitButton().disabled).toBe(false)
})

it('清单更新了、正在看的文件还没读到新的：标明正在更新，这个文件夹先不能提交', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  let done: (value: ChangeText) => void = () => {}
  api.changeText.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  api.snap = snapshot(places().map(item => item.main ? { ...item, stamp: 's2' } : item))
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(within(card()).getByText(t('dispatch.changes.text.updating'))).toBeTruthy()
  expect(commitButton().disabled).toBe(true)
  expect(place('主文件夹 main').getByText(t('dispatch.changes.commit.syncing'))).toBeTruthy()
  fireEvent.click(commitButton())
  expect(api.commitChanges).not.toHaveBeenCalled()
  // 别的文件夹不受影响。
  expect(commitButton(place('分支 coupon-ui coupon')).disabled).toBe(false)
  await act(async () => { done(priceText()) }); await settle()
  expect(within(card()).queryByText(t('dispatch.changes.text.updating'))).toBeNull()
  expect(commitButton().disabled).toBe(false)
  fireEvent.click(commitButton()); await settle()
  expect(api.commitChanges.mock.calls[0]![3]).toBe('s2')
})

it('文件没读出来和「已经不在改动里」是两回事：没读出来不记住，可以再试', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(place('主文件夹 main').getByRole('button', { name: /结算页加优惠券/u }))
  api.changeText.mockRejectedValueOnce(new Error('ipc'))
  fireEvent.click(fileButton('src/pay/page.tsx')); await settle()
  const failed = body().getByRole('alert')
  expect(failed.textContent).toContain(t('dispatch.changes.text.failed'))
  expect(body().queryByText(t('dispatch.changes.text.gone'))).toBeNull()
  const calls = api.changeText.mock.calls.length
  fireEvent.click(within(failed).getByRole('button', { name: t('dispatch.changes.retry') })); await settle()
  expect(api.changeText.mock.calls.length).toBe(calls + 1)
  expect(body().queryByRole('alert')).toBeNull()
  expect(lineButton('// src/pay/page.tsx')).toBeTruthy()
})

it('一个文件夹的文件全部提交完以后，「提交好了」仍然看得见', async () => {
  const api = bridge()
  await open(api)
  const tree = () => place('分支 coupon-ui coupon')
  fireEvent.click(commitButton(tree())); await settle()
  expect(tree().getByText(t('dispatch.changes.open.none'))).toBeTruthy()
  expect(tree().getByRole('status').textContent).toBe(t('dispatch.changes.commit.ok'))
  expect(tree().queryByRole('textbox')).toBeNull()
})

it('记住的文件内容不无限攒：离开清单又没有意见的丢掉，回来要重新读', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(place('主文件夹 main').getByRole('button', { name: /结算页加优惠券/u }))
  fireEvent.click(fileButton('src/pay/page.tsx')); await settle()
  const reads = () => api.changeText.mock.calls.filter(call => call[2] === 'src/pay/page.tsx').length
  // 已提交的内容读过就不再读。
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  fireEvent.click(fileButton('src/pay/page.tsx')); await settle()
  expect(reads()).toBe(1)
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  // 那次提交离开清单再回来：内容已经丢掉，重新读。
  const full = api.snap
  api.snap = snapshot(places().map(item => item.main ? { ...item, commits: [] } : item))
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  api.snap = full
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  fireEvent.click(fileButton('src/pay/page.tsx')); await settle()
  expect(reads()).toBe(2)
})

it('刷新后行数变少，键盘的落脚点收回到还在的行上', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  const stops = () => body().getAllByRole('button').filter(button => button.dataset.ln !== undefined && button.tabIndex === 0)
  fireEvent.focus(lineButton('// 结尾'))
  expect(stops()).toEqual([lineButton('// 结尾')])
  api.texts.set(fileKey(main, 'src/cart/price.ts'), { hunks: [[same(1, 'export function price(cart) {'), same(3, '}')]] })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(stops()).toEqual([lineButton('}')])
})

// ——— 文案顾问提的三处交互 ———

it('有没发出去的意见时群聊顶部的入口标出条数；写了意见的文件默认不勾，自己再勾上就按他的，意见删掉后恢复默认', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  expect(picks()[1]!.checked).toBe(true)
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  expect(picks().map(box => box.checked)).toEqual([false, false, true, true, true])
  expect(commitButton().textContent).toBe('提交 3 个文件')
  // 全选也不带上它。
  const all = place('主文件夹 main').getByRole('checkbox', { name: t('dispatch.changes.commit.all') }) as HTMLInputElement
  expect(all.checked).toBe(true)
  // 回群聊：入口上有条数，读屏读得到。
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  const badge = within(entry()!).getByRole('img', { name: '1 条意见还没发' })
  expect(badge.textContent).toBe('1'); expect(entry()!.getAttribute('aria-describedby')).toBe(badge.id)
  fireEvent.click(entry()!); await settle()
  // 自己勾上就按他的。
  fireEvent.click(picks()[1]!)
  expect(picks()[1]!.checked).toBe(true)
  fireEvent.click(commitButton()); await settle()
  expect(api.commitChanges.mock.calls[0]![2]).toContain('src/cart/price.ts')
})

it('意见删掉以后勾选恢复默认，入口上的条数也没了', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  expect(picks()[1]!.checked).toBe(false)
  fireEvent.click(body().getByRole('button', { name: '删掉这条意见：优惠券不能减成负数' })); await settle()
  expect(picks()[1]!.checked).toBe(true)
  fireEvent.keyDown(document, { key: 'Escape' }); await settle()
  expect(within(entry()!).queryByRole('img')).toBeNull()
})

it('写到一半没点「先记下」的意见，切文件、切群、离开页面都不丢；别的文件有草稿时不能发并指出是哪个文件，点一下过去；取消才丢', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  await writeNote('// src/cart/coupon.ts', '补上测试')
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  fireEvent.click(lineButton('return cart.total - cart.coupon'))
  fireEvent.change(editor(), { target: { value: '写到一半' } })
  // 点别的行不会把它冲掉。
  fireEvent.click(lineButton('return cart.total'))
  expect(editor().value).toBe('写到一半')
  // 切到别的文件：发不了，写明是哪个文件。
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  expect(body().queryByRole('textbox')).toBeNull()
  expect(sendButton().disabled).toBe(true)
  const why = document.getElementById(sendButton().getAttribute('aria-describedby')!)!
  expect(why.textContent).toContain(t('dispatch.changes.draft'))
  // 切群、回群聊再回来。
  fireEvent.click(groupButton('知识库')); await settle()
  fireEvent.click(groupButton('网店')); await settle()
  fireEvent.click(entry()!); await settle()
  // 点文件名过去，草稿还在原来那一行下面。
  fireEvent.click(within(document.getElementById(sendButton().getAttribute('aria-describedby')!)!).getByRole('button', { name: 'price.ts' })); await settle()
  expect(fileButton('src/cart/price.ts').getAttribute('aria-current')).toBe('true')
  expect(editor().value).toBe('写到一半')
  expect(lineButton('return cart.total - cart.coupon').closest('div')!.parentElement!.querySelector('textarea')).toBe(editor())
  // 取消才丢。
  fireEvent.click(body().getByRole('button', { name: t('dispatch.changes.note.cancel') })); await settle()
  expect(sendButton().disabled).toBe(false)
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  expect(body().queryByRole('textbox')).toBeNull()
})

it('这个文件夹列出的提交里已有同名标题时，提交说明不预填', async () => {
  expect(defaultSay({ commits: [{ sha: 'a', title: '结算页支持优惠券', at: 0, files: [] }] }, '结算页支持优惠券')).toBe('')
  expect(defaultSay({ commits: [{ sha: 'a', title: '别的', at: 0, files: [] }] }, '结算页支持优惠券')).toBe('结算页支持优惠券')
  const api = bridge()
  await open(api)
  // 用默认说明提交一批，剩下的那批说明留空让他写。
  fireEvent.click(picks()[3]!)
  fireEvent.click(commitButton()); await settle()
  const say = place('主文件夹 main').getByRole('textbox', { name: t('dispatch.changes.commit.label') }) as HTMLTextAreaElement
  expect(say.value).toBe('')
  expect(commitButton().disabled).toBe(true)
  expect(place('主文件夹 main').getByText(t('dispatch.changes.commit.noText'))).toBeTruthy()
  // 别的文件夹没有同名的提交，照旧预填。
  expect((place('分支 coupon-ui coupon').getByRole('textbox', { name: t('dispatch.changes.commit.label') }) as HTMLTextAreaElement).value).toBe('结算页支持优惠券')
})

it('存密码的文件上写到一半的意见：文件离开清单再从提示回来记下，也不带那一行原文', async () => {
  const api = bridge()
  api.texts.set(fileKey(main, '.env'), { hunks: [[added(1, 'DB_PASSWORD=hunter2')]] })
  await open(api)
  fireEvent.click(fileButton('.env')); await settle()
  fireEvent.click(lineButton('DB_PASSWORD=hunter2'))
  fireEvent.change(editor(), { target: { value: '删掉这一行' } })
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  api.snap = snapshot(places().map(item => item.main ? { ...item, files: item.files.filter(one => one.path !== '.env') } : item))
  api.texts.set(fileKey(main, '.env'), null)
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  fireEvent.click(within(document.getElementById(sendButton().getAttribute('aria-describedby')!)!).getByRole('button', { name: '.env' })); await settle()
  fireEvent.click(body().getByRole('button', { name: t('dispatch.changes.note.save') })); await settle()
  expect(pendingNotes('网店')[0]!.secret).toBe(true)
  fireEvent.click(sendButton()); await settle()
  expect(api.say.mock.calls[0]![1]).toContain('删掉这一行')
  expect(api.say.mock.calls[0]![1]).not.toContain('hunter2')
})

it('写到一半时文件夹换了分支：写明按原来那个分支算，记下和发出去的都是原来的分支并标出来，换回来就恢复', async () => {
  const api = bridge()
  const refresh = async () => { fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle() }
  const branch = (name: string) => { api.snap = snapshot(places().map(item => item.main ? { ...item, branch: name, stamp: name } : item)) }
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  fireEvent.click(lineButton('return cart.total - cart.coupon'))
  fireEvent.change(editor(), { target: { value: '先判空' } })
  branch('other'); await refresh()
  expect(body().getByText(t('dispatch.changes.draft.branch'))).toBeTruthy()
  fireEvent.click(body().getByRole('button', { name: t('dispatch.changes.note.save') })); await settle()
  expect(pendingNotes('网店').map(note => [note.branch, note.stale])).toEqual([['main', 'branch']])
  // 那一行在新分支上一模一样，也不能当成没变。
  await refresh()
  expect(pendingNotes('网店')[0]!.stale).toBe('branch')
  branch('main'); await refresh()
  expect(pendingNotes('网店')[0]!.stale).toBeUndefined()
  branch('other'); await refresh()
  fireEvent.click(sendButton()); await settle()
  expect(api.say.mock.calls[0]![1]).toContain('（分支 main）')
  expect(api.say.mock.calls[0]![1]).toContain(t('dispatch.changes.say.stale.branch'))
})

it('把意见或检查报错发回群里以后，提交说明仍默认填原来那件事，不填发回去的那段话', async () => {
  const note: ChangeNote = { id: 'n', place: main, path: 'a.ts', text: '改' }
  const sent = notesText([note], t), refused = refusedText({ id: main, main: true }, '没过', t)
  expect(saidGoal([{ goal: refused }, { goal: sent }, { goal: '结算页支持优惠券' }], t)).toBe('结算页支持优惠券')
  const seen = t('dispatch.preview.say.head', { n: 2 }), broken = t('dispatch.preview.say.failed', { why: '少装了东西', detail: '错' })
  expect(saidGoal([{ goal: seen }, { goal: broken.split('\n')[0]! }, { goal: '结算页支持优惠券' }], t)).toBe('结算页支持优惠券')
  expect(saidGoal([{ goal: refused.split('\n')[0]! }, { goal: sent.split('\n')[0]! }], t)).toBe('')
  const task = (id: string, goal: string) => ({ id, goal, state: 'done' as const, steps: [], results: [], startedAt: now, lastAt: now })
  await open(bridge({ chat: { tasks: [task('t2', sent), task('t1', '结算页支持优惠券')] } }))
  expect((place('主文件夹 main').getByRole('textbox', { name: t('dispatch.changes.commit.label') }) as HTMLTextAreaElement).value).toBe('结算页支持优惠券')
})

it('改动全没了、又没有提交时，写到一半的意见仍能记下或取消，记下的意见也能打开看', async () => {
  const api = bridge()
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  fireEvent.click(lineButton('return cart.total - cart.coupon'))
  fireEvent.change(editor(), { target: { value: '先判空' } })
  api.snap = snapshot([{ id: main, main: true, branch: 'main', stamp: '空', files: [], commits: [] }])
  api.texts.set(fileKey(main, 'src/cart/price.ts'), null)
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(editor().value).toBe('先判空')
  fireEvent.click(body().getByRole('button', { name: t('dispatch.changes.note.save') })); await settle()
  expect(sendButton().disabled).toBe(false)
  expect(within(card()).getByText('先判空')).toBeTruthy()
  fireEvent.click(sendButton()); await settle()
  expect(api.say).toHaveBeenCalledTimes(1)
  fireEvent.click(entry()!); await settle()
  expect(screen.getByText(t('dispatch.changes.empty.title'))).toBeTruthy()
})

/** 另开的一件事：副本只有一处，改动是和项目比出来的，没有提交记录。 */
const copy = '/Users/me/.things/shop-web/1'
const thingGroups = (more: Partial<GroupInfo> = {}) => [group('网店'), group('网店#1', { name: '网店', dir: copy, thing: { parent: '网店', title: '改结算页', state: 'open' as const, openedAt: now - 20 * min }, ...more })]
const thingPlace = (stamp = 't1', files = [file('src/cart/price.ts', 'edited', 1, 1), file('.env', 'added', 2, 0, { secret: true })]): ChangePlace => ({ id: copy, branch: 'thing-1', stamp, files, commits: [] })
/** 另开的事和群各有各的改动：按 key 给。 */
function thingBridge(more: Partial<GroupInfo> = {}) {
  const api = bridge({ groups: thingGroups(more) })
  const byKey: Record<string, ChangesSnapshot> = { 网店: snapshot(), '网店#1': snapshot([thingPlace()]) }
  api.changes.mockImplementation(async key => byKey[key] ?? null)
  api.texts.set(fileKey(copy, 'src/cart/price.ts'), priceText())
  return Object.assign(api, { byKey })
}
/** 打开调度页，进「网店」群，在「改结算页」那一块点「看改动」；into 为假时停在群里。 */
async function openThing(api: Api, into = true) {
  const page = render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  fireEvent.click(groupButton('网店')); await settle()
  if (into) { fireEvent.click(block('改结算页').getByRole('button', { name: /^看改动/u })); await settle() }
  return page
}
const mergeButton = () => within(card()).getByRole('button', { name: /^(合回项目|正在合回…)$/u }) as HTMLButtonElement
const mergeSay = () => within(card()).getByRole('textbox', { name: t('dispatch.thing.merge.label') }) as HTMLTextAreaElement
const outcome = () => card().querySelector('[data-s]:is([role=alert], [role=status])')
const mergePaths = () => within(within(card()).getByRole('list', { name: t('dispatch.thing.merge.paths') })).getAllByRole('listitem').map(item => item.textContent)

it('副本只有旧事待核对，回去看直接打开旧事', async () => {
  const api = thingBridge()
  const chat = api.chats.get('网店#1')!
  chat.tasks.push({ ...chat.tasks[0]!, id: '之前的事', startedAt: now - 80 * min, goal: '之前的目标', acceptance: {
    doer: [], items: [{ id: '待查', state: 'open', text: '仍待核对的旧标准' }],
  } })
  await openThing(api)
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.accept.merge.open') }))
  await settle()
  expect(screen.getByText('仍待核对的旧标准')).toBeTruthy()
})

it('合回前列齐副本里所有事未通过和待核对的标准，不串到主群，也不阻拦合回', async () => {
  const api = thingBridge()
  for (const [key, chat] of api.chats) chat.tasks[0]!.acceptance = {
    items: [{ id: '一', state: 'unsure', text: key + '的标准', why: '还没有证据。' }], doer: ['claude'],
  }
  const chat = api.chats.get('网店#1')!
  chat.tasks.push({ ...chat.tasks[0]!, id: '旧事', acceptance: { doer: [], items: [
    { id: '旧一', state: 'unmet', text: '旧事没做到', why: '金额有误', proof: [{ by: 'me', kind: 'seen', at: now, text: '不对' }] },
    { id: '旧二', state: 'open', text: '旧事尚待核对' },
    { id: '旧三', state: 'unsure', text: '旧事缺依据', why: '没有依据' },
  ] } })
  await openThing(api)
  for (const text of ['旧事没做到', '旧事缺依据', '旧事尚待核对']) expect(card().textContent).toContain(text)
  expect(card().textContent).toContain('网店#1的标准')
  expect(card().textContent).not.toContain('网店的标准')
  expect(mergeButton().disabled).toBe(false)
  fireEvent.click(mergeButton())
  await settle()
  expect(api.mergeThing).toHaveBeenCalledOnce()
})

it('一件事的「看改动」：一张清单是它和项目相比的全部改动，不勾选不提交，换成写一句说明再「合回项目」；意见发回这件事', async () => {
  const api = thingBridge()
  await openThing(api)
  expect(api.changes).toHaveBeenLastCalledWith('网店#1')
  const one = place('改结算页')
  expect(list().getAllByRole('region')).toHaveLength(1)
  expect(one.getByRole('heading', { level: 4 }).textContent).toBe('全部改动2')
  expect(one.queryAllByRole('checkbox')).toEqual([])
  expect(one.queryByRole('button', { name: /^提交/u })).toBeNull()
  expect(card().textContent).not.toMatch(/thing-1|分支|工作树/u)
  // 说明默认用事名；点了才合，不会自己合。
  expect(mergeSay().value).toBe('改结算页')
  expect(mergeButton().disabled).toBe(false)
  expect(card().textContent).toContain(t('dispatch.thing.merge.local'))
  expect(api.mergeThing).not.toHaveBeenCalled()
  fireEvent.change(mergeSay(), { target: { value: '  ' } })
  expect(mergeButton().disabled).toBe(true)
  expect(document.getElementById(mergeButton().getAttribute('aria-describedby')!)!.textContent).toBe(t('dispatch.thing.merge.noText'))
  // 照旧看每一行、写意见，发回的是这件事。
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  expect(api.changeText).toHaveBeenLastCalledWith('网店#1', copy, 'src/cart/price.ts', undefined)
  expect(card().textContent).toContain('「改结算页」的改动')
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  fireEvent.click(sendButton()); await settle()
  expect(api.say).toHaveBeenCalledTimes(1)
  expect(api.say.mock.calls[0]![0]).toBe('网店#1')
  expect(api.say.mock.calls[0]![1]).toContain(`这件事的副本 ${copy}，src/cart/price.ts，第 2 行`)
  expect(api.say.mock.calls[0]![1]).not.toMatch(/主文件夹|分支|还没提交/u)
  expect(api.chats.get('网店')!.messages).toEqual([])
})

it('这件事还在干时不能合回，说明为什么；群的看改动照旧能勾选提交，两边的清单和意见不串', async () => {
  const api = thingBridge({ busy: true })
  await openThing(api)
  expect(mergeButton().disabled).toBe(true)
  expect(document.getElementById(mergeButton().getAttribute('aria-describedby')!)!.textContent).toBe(t('dispatch.thing.merge.working'))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '这件事的意见')
  expect(pendingNotes('网店#1')).toHaveLength(1)
  expect(pendingNotes('网店')).toHaveLength(0)
  // 回到群聊再看群的改动：是群自己的两处，能勾选提交，没有合回。
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.changes.back') })); await settle()
  expect(document.activeElement).toBe(screen.getByRole('region', { name: '改结算页' }))
  fireEvent.click(entry()!); await settle()
  expect(api.changes).toHaveBeenLastCalledWith('网店')
  expect(list().getAllByRole('region')).toHaveLength(2)
  expect(picks().length).toBeGreaterThan(0)
  expect(within(card()).queryByRole('button', { name: /^合回项目/u })).toBeNull()
  expect(card().textContent).not.toContain('这件事的意见')
})

it('合回成了：说清已经合回、只在这台电脑上，这件事只留记录，不能接着说', async () => {
  const api = thingBridge()
  await openThing(api)
  fireEvent.change(mergeSay(), { target: { value: '结算页改成一步' } })
  fireEvent.click(mergeButton()); await settle()
  expect(api.mergeThing).toHaveBeenCalledTimes(1)
  expect(api.mergeThing).toHaveBeenCalledWith('网店#1', 't1', '结算页改成一步')
  // 清单还没读回来就已经按收尾了算：回到它的记录。
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
  expect(screen.getByRole('status').textContent).toBe('「改结算页」已合回这台电脑的项目里，不会自动传到网上')
  expect(screen.getByRole('note').textContent).toContain(t('dispatch.thing.merged'))
  // 收进按天的记录里，只剩能看的：不能接着说，也不能再看改动。
  expect(block('改结算页').queryByRole('button', { name: /接着说|看改动/u })).toBeNull()
  expect(within(screen.getByRole('combobox', { name: t('dispatch.sayTo') })).queryByRole('option', { name: /改结算页/u })).toBeNull()
})

it('合回的每种结果都有明白的话和下一步', async () => {
  const api = thingBridge()
  await openThing(api)
  const go = async (result: MergeResult) => { api.merges.push(result); fireEvent.click(mergeButton()); await settle() }
  // 没成的几种：只说话。
  for (const state of ['empty', 'busy', 'interrupted', 'locked', 'no-branch', 'identity', 'folder-missing', 'copy-missing', 'mismatch', 'failed'] as const) {
    await go({ state })
    expect(outcome()!.textContent).toBe(t(`dispatch.thing.merge.${state}`))
    expect(outcome()!.textContent).not.toMatch(/工作树|分支|冲突/u)
    expect(mergeButton().disabled).toBe(false)
  }
  expect(outcome()!.getAttribute('role')).toBe('alert')
  // 后台抛错也当没合成。
  api.mergeThing.mockRejectedValueOnce(new Error('断了'))
  fireEvent.click(mergeButton()); await settle()
  expect(outcome()!.textContent).toBe(t('dispatch.thing.merge.failed'))
  // 中间变过：自动重新读一遍，请他再看。
  const reads = api.changes.mock.calls.length
  api.byKey['网店#1'] = snapshot([thingPlace('t2', [file('src/cart/price.ts', 'edited', 3, 1)])])
  await go({ state: 'changed' })
  expect(api.changes.mock.calls.length).toBe(reads + 1)
  expect(outcome()!.textContent).toBe(t('dispatch.thing.merge.changed'))
  expect(place('改结算页').getByRole('heading', { level: 4 }).textContent).toBe('全部改动1')
  // 再点用的是新读到的那一版。
  await go({ state: 'overlap', paths: ['src/cart/price.ts', 'README.md'] })
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't2', '改结算页')
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.overlap'))
  expect(mergePaths()).toEqual(['src/cart/price.ts', 'README.md'])
  // 像存密码的文件：列出来，确认后带上再合一次。
  await go({ state: 'secret', paths: ['.env'] })
  expect(mergePaths()).toEqual(['.env'])
  api.merges.push({ state: 'busy' })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.secretGo') })); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't2', '改结算页', true)
  expect(outcome()!.textContent).toBe(t('dispatch.thing.merge.busy'))
  // 文件太多只列前 20 个。
  await go({ state: 'conflict', paths: Array.from({ length: 23 }, (_, index) => `src/f${index}.ts`) })
  expect(mergePaths()).toHaveLength(21)
  expect(mergePaths().at(-1)).toBe('还有 3 个文件没列出来')
  // 这件事的文件又变了，旧结果不再留着。
  api.byKey['网店#1'] = snapshot([thingPlace('t3')])
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle()
  expect(outcome()).toBeNull()
})

it('改到同一处：列出文件，点一下向这件事发一句话让它合好；没送到留在原处说原因', async () => {
  const api = thingBridge()
  await openThing(api)
  api.merges.push({ state: 'conflict', paths: ['src/cart/price.ts'] })
  fireEvent.click(mergeButton()); await settle()
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.conflict'))
  expect(mergePaths()).toEqual(['src/cart/price.ts'])
  const fix = () => within(card()).getByRole('button', { name: t('dispatch.thing.merge.conflictFix') })
  api.said = 'failed'
  fireEvent.click(fix()); await settle()
  expect(card().textContent).toContain(t('dispatch.say.failed'))
  api.said = 'ok'
  fireEvent.click(fix()); await settle()
  const text = conflictText(['src/cart/price.ts'], t)
  expect(api.say).toHaveBeenLastCalledWith('网店#1', text, undefined, undefined, false, '', 't1', expect.any(String))
  expect(text).toContain('先把项目最新的改动合进来')
  expect(text).toContain('拿不准留哪边，先问我')
  expect(text).toContain('src/cart/price.ts')
  // 发出去就回到这件事的对话。
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
  expect(screen.getByRole('region', { name: '改结算页' })).toBeTruthy()
})

it('副本里自带版本记录的文件夹带不进项目：列出是哪个，能让它处理，没有硬合的按钮', async () => {
  const api = thingBridge()
  api.byKey['网店#1'] = snapshot([thingPlace('t1', [file('小程序/', 'added')])])
  api.texts.set(fileKey(copy, '小程序/'), { state: 'repo', hunks: [] })
  await openThing(api)
  expect(card().textContent).toContain('小程序/')
  fireEvent.click(within(card()).getByRole('button', { name: /小程序\// })); await settle()
  expect(card().textContent).toContain(t('dispatch.changes.text.repo'))
  api.merges.push({ state: 'nested', paths: ['小程序/'] })
  fireEvent.click(mergeButton()); await settle()
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.nested'))
  expect(mergePaths()).toEqual(['小程序/'])
  expect(within(outcome()!).getAllByRole('button').map(button => button.textContent)).toEqual([t('dispatch.thing.merge.nestedFix')])
  fireEvent.click(within(outcome()!).getByRole('button')); await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店#1', mergePathsText('nested', ['小程序/'], 1, t), undefined, undefined, false, '', 't1', expect.any(String))
})

it('没入库的文件带不进项目：逐个写原因；答应不带才继续合，前面答应过的一起带上；名单可以发回去处理', async () => {
  const api = thingBridge()
  await openThing(api)
  api.merges.push({ state: 'secret', paths: ['.env'] })
  fireEvent.click(mergeButton()); await settle()
  api.merges.push({ state: 'left', files: [{ path: '成果/密钥.pem', why: 'secret' }, { path: '成果/报告.pdf', why: 'differs' }], total: 9, mark: '甲:' })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.secretGo') })); await settle()
  expect(mergePaths()).toEqual(['成果/密钥.pem（像存了密码或密钥）', '成果/报告.pdf（项目里同一位置有别的内容）', '还有 7 个文件没列出来'])
  expect(outcome()!.textContent).toContain('找不回来')
  expect(outcome()!.textContent).not.toMatch(/工作树|分支|冲突|Git/u)
  api.merges.push({ state: 'busy' })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.leftGo') })); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't1', '改结算页', true, { left: '甲:' })
  // 重新点合回就从头问起，不沿用之前答应过的。
  api.merges.push({ state: 'left', files: [{ path: '成果/报告.pdf', why: 'differs' }], total: 1, mark: '乙:' })
  fireEvent.click(mergeButton()); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't1', '改结算页')
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.nestedFix') })); await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店#1', mergePathsText('left', ['成果/报告.pdf'], 1, t), undefined, undefined, false, '', 't1', expect.any(String))
})

it('原来那条分支上还有没进项目的提交：写明是哪条、涉及哪些文件；能让它处理，答应先不带才继续合，前面答应过的一起带上', async () => {
  const api = thingBridge(), text = '分支「monitor/甲」上的提交（报告.md）'
  await openThing(api)
  api.merges.push({ state: 'left', files: [{ path: '成果/报告.pdf', why: 'differs' }], total: 1, mark: '甲:' })
  fireEvent.click(mergeButton()); await settle()
  api.merges.push({ state: 'stray', tip: '提交甲', text })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.leftGo') })); await settle()
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.stray'))
  expect(mergePaths()).toEqual([text])
  expect(outcome()!.textContent).toContain('这些内容会留着')
  api.merges.push({ state: 'busy' })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.leftGo') })); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't1', '改结算页', false, { left: '甲:', stray: '提交甲' })
  api.merges.push({ state: 'stray', tip: '提交甲', text })
  fireEvent.click(mergeButton()); await settle()
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.nestedFix') })); await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店#1', mergePathsText('stray', [text], 1, t), undefined, undefined, false, '', 't1', expect.any(String))
  expect(mergePathsText('stray', [text], 1, t)).toContain('要的接到你现在做的这一版里')
})

it('合回会把项目里原来那份也删掉的，名单里写明；合进去以后没能放回项目的，照实列出来', async () => {
  const api = thingBridge()
  await openThing(api)
  api.merges.push({ state: 'left', files: [{ path: '密钥.pem', why: 'secret', gone: true }], total: 1, mark: '甲:' })
  fireEvent.click(mergeButton()); await settle()
  expect(mergePaths()).toEqual(['密钥.pem（像存了密码或密钥）（合回后，项目里原来那份也会删掉）'])
  api.byKey['网店#1'] = snapshot([thingPlace('t2', [file('主文件', 'edited')])])
  api.merges.push({ state: 'kept', paths: ['成果/报告.pdf'] })
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.leftGo') })); await settle()
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.kept'))
  expect(mergePaths()).toEqual(['成果/报告.pdf'])
})

it('没有要合回的改动、但副本里还有没进项目的文件时照实列出来', async () => {
  const api = thingBridge()
  await openThing(api)
  api.merges.push({ state: 'empty', paths: ['成果/报告.pdf'] })
  fireEvent.click(mergeButton()); await settle()
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.emptyLeft'))
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.emptyLeftNext'))
  expect(mergePaths()).toEqual(['成果/报告.pdf'])
})

it('开工后项目换到了别的分支：说清现在在哪、怎么回去，答应才合到现在这里；原来的没了就不提切回去', async () => {
  const api = thingBridge()
  await openThing(api)
  api.merges.push({ state: 'moved', branch: '新主线' })
  fireEvent.click(mergeButton()); await settle()
  expect(outcome()!.textContent).toContain('新主线')
  expect(outcome()!.textContent).not.toContain('切回')
  api.merges.push({ state: 'moved', branch: '实验', from: 'main' })
  fireEvent.click(mergeButton()); await settle()
  expect(outcome()!.textContent).toContain(t('dispatch.thing.merge.moved', { branch: '实验' }))
  expect(outcome()!.textContent).toContain('把项目切回 main')
  expect(outcome()!.textContent).not.toMatch(/工作树|分支|冲突/u)
  api.merges.push({ state: 'ok', sha: 'mmm', branch: '实验' })
  fireEvent.click(within(card()).getByRole('button', { name: '就合到「实验」' })); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't1', '改结算页', false, { branch: '实验' })
  expect(screen.getAllByRole('status').map(item => item.textContent)).toContain(t('dispatch.thing.mergeDoneAt', { title: '改结算页', branch: '实验' }))
})

/** 后台会管立项以后的事：只给合回前检查和草稿用得着的几样。 */
const projectOf = (read: () => ProjectSnapshot, more: Partial<ProjectBridge> = {}) => ({ onChange: () => () => {}, drafts: async () => [], saveDraft: async () => true, clearLetter: async () => true, notes: async () => [], saveNote: async () => true, read: async (key: string) => key === '网店' ? read() : null, ...more }) as unknown as ProjectBridge
const plainProject: ProjectSnapshot = { limits: { used: 0 }, broken: [], letters: [] }

it('先答应合到现在的分支、再说这次不查：两样都带上，合回后两样都写明；重新点合回从头问', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  await openThing(api)
  api.merges.push({ state: 'moved', branch: '实验' }, { state: 'no-check' })
  fireEvent.click(mergeButton()); await settle()
  fireEvent.click(within(card()).getByRole('button', { name: '就合到「实验」' })); await settle()
  api.merges.push({ state: 'no-check' })
  fireEvent.click(mergeButton()); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't1', '改结算页')
  api.merges.push({ state: 'moved', branch: '实验' }, { state: 'no-check' })
  fireEvent.click(mergeButton()); await settle()
  fireEvent.click(within(card()).getByRole('button', { name: '就合到「实验」' })); await settle()
  api.merges.push({ state: 'ok', sha: 'mmm', branch: '实验', check: 'skipped' })
  fireEvent.click(within(card()).getByRole('button', { name: t('project.check.skip') })); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't1', '改结算页', false, { branch: '实验', unchecked: true })
  expect(screen.getAllByRole('status').map(item => item.textContent)).toContain(t('project.check.skippedAt', { title: '改结算页', branch: '实验' }))
})

it('检查被删掉了：点「用原来的检查再查」就照那条查，没过再查一次还是照它', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  await openThing(api)
  api.merges.push({ state: 'no-check', was: { run: '查', say: '算一遍', here: true, agreed: true } }, { state: 'check', why: 'failed', detail: '' }, { state: 'ok', sha: 'mmm', check: 'passed' })
  fireEvent.click(mergeButton()); await settle()
  for (const label of ['project.check.former', 'project.check.again'] as const) {
    fireEvent.click(within(card()).getByRole('button', { name: t(label) })); await settle()
    expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't1', '改结算页', false, { former: true })
  }
})

/** 合回一直没返回的那件事：检查什么时候开始、查的是哪件由测试定。 */
async function checkingThing(stopCheck: ProjectBridge['stopCheck']) {
  let checking: ProjectSnapshot['checking'], tell = () => {}, finish: (result: MergeResult) => void = () => {}
  const api = Object.assign(thingBridge(), { project: projectOf(() => ({ ...plainProject, ...(checking && { checking }) }), { stopCheck, onChange: listener => { tell = listener; return () => {} } }) })
  api.mergeThing.mockImplementation(() => new Promise(resolve => { finish = resolve }))
  const page = await openThing(api)
  fireEvent.click(mergeButton()); await settle()
  return { page, api, check: async (next: ProjectSnapshot['checking']) => { checking = next; act(() => tell()); await settle() }, finish: async (result: MergeResult) => { finish(result); await settle() } }
}
const stopButton = () => within(card()).queryByRole('button', { name: /^(停下检查|正在停下…)$/u }) as HTMLButtonElement | null

it('点「停下检查」马上写「正在停下…」、不能再点，换页回来还是；检查没了才收起', async () => {
  const stopCheck = vi.fn(async () => true), { check, finish } = await checkingThing(stopCheck)
  expect(stopButton()).toBeNull()
  await check({ key: '网店#1', startedAt: now })
  fireEvent.click(stopButton()!); await settle()
  // 停的是这一件，不是这个项目正在查的随便哪件。
  expect(stopCheck.mock.calls).toEqual([['网店#1']])
  expect([stopButton()!.textContent, stopButton()!.disabled]).toEqual(['正在停下…', true])
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.changes.back') })); await settle()
  fireEvent.click(block('改结算页').getByRole('button', { name: /看改动|合回项目/u })); await settle()
  expect([stopButton()!.textContent, stopButton()!.disabled]).toEqual(['正在停下…', true])
  await check(undefined); await finish({ state: 'check', why: 'stopped', detail: '' })
  expect(stopButton()).toBeNull()
  expect(within(card()).getByText(t('project.check.stopped')).closest('[data-s]')!.getAttribute('role')).toBe('status')
  expect(within(card()).getByRole('button', { name: '再查一次' })).toBeTruthy()
})

it('没停成：写明没做成，还能再点', async () => {
  const { check } = await checkingThing(async () => false)
  await check({ key: '网店#1', startedAt: now + 1 })
  fireEvent.click(stopButton()!); await settle()
  expect([stopButton()!.textContent, stopButton()!.disabled]).toEqual(['停下检查', false])
  expect(within(card()).getByRole('alert').textContent).toBe(t('project.failed'))
})

it('排队等着的那件写明前面还有一件在查，点停下只退出自己的排队', async () => {
  const stopCheck = vi.fn(async () => true), { check } = await checkingThing(stopCheck)
  await check({ key: '网店#2', startedAt: now })
  expect(within(card()).getByText('前面还有一件在查，查完再查这件。项目还没有动。')).toBeTruthy()
  fireEvent.click(stopButton()!); await settle()
  expect(stopCheck.mock.calls).toEqual([['网店#1']])
})

it('没点合回的那件，不写别的事正在查', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => ({ ...plainProject, checking: { key: '网店#2', startedAt: now } })) })
  await openThing(api)
  expect(stopButton()).toBeNull()
})

it.each([['failed', '检查没通过'], ['unrun', '检查没跑起来'], ['timeout', '检查跑得太久，停下了'], ['stopped', '检查被你停下了']] as const)('上次合回没成是 %s：写在那件事上', async (unmerged, why) => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  api.list = api.list.map(item => item.thing ? { ...item, thing: { ...item.thing, unmerged } } : item)
  // 群里也记了同一句，卡片上只写一遍。
  const text = `合回没成：${why}。项目没有动。`, chat = api.chats.get('网店#1')!
  api.chats.set('网店#1', { ...chat, messages: [...chat.messages, { id: '没合成', at: now, from: 'claude', kind: 'status', text }] })
  await openThing(api, false)
  expect(block('改结算页').getAllByText(text)).toHaveLength(1)
})

it.each([['checking', '没发出去：正在检查合回后的样子，查完再说。急的话先点「停下检查」。'], ['limit', '没发出去：被用量上限挡住了。先回到群里，在说话框上面选怎么办，再回来发。']] as const)('看改动里发意见，后台回 %s：写明原因，意见留着', async (state, why) => {
  const api = bridge()
  api.said = state
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '不能减成负数')
  fireEvent.click(sendButton()); await settle()
  expect(within(card()).getByText(`${why}意见都还留着。`)).toBeTruthy()
  expect(pendingNotes('网店')).toHaveLength(1)
  api.said = 'ok'
  fireEvent.click(sendButton()); await settle()
  expect(pendingNotes('网店')).toHaveLength(0)
})

it('检查没过的，发回去让它弄时正好到线：写明先去哪里选', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  await openThing(api)
  api.merges.push({ state: 'conflict', paths: ['a.ts'] })
  fireEvent.click(mergeButton()); await settle()
  api.said = 'limit'
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.conflictFix') })); await settle()
  expect(within(card()).getByText(t('dispatch.aside.limit'))).toBeTruthy()
})

/** 到线、放开都从后台来：换一份现状，叫页面重读。 */
function limited() {
  let current = plainProject, tell = (_key: string) => {}
  const project = projectOf(() => current, { onChange: listener => { tell = listener; return () => {} } })
  return { project, async hit(on: boolean) { current = on ? { ...plainProject, limits: { used: 3, hit: { kind: 'day', used: 3, max: 2, digest: '卡一' } } } : plainProject; act(() => tell('网店')); await settle() } }
}

it('发意见被用量上限挡住，回群里加过再回来：红字收走，意见还在；没加过就照旧写着', async () => {
  const api = bridge(), { project, hit } = limited(), why = `${t('dispatch.aside.limit')}意见都还留着。`
  await open(Object.assign(api, { project }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '不能减成负数')
  api.said = 'limit'
  fireEvent.click(sendButton()); await settle()
  await hit(true)
  const leave = async () => { fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.back') })); await settle() }
  await leave()
  fireEvent.click(entry()!); await settle()
  expect(within(card()).getByText(why)).toBeTruthy()
  await leave()
  await hit(false)
  fireEvent.click(entry()!); await settle()
  expect(within(card()).queryByText(why)).toBeNull()
  expect(pendingNotes('网店')).toHaveLength(1)
  // 又到线、又被挡住，照样写出来。
  fireEvent.click(sendButton()); await settle()
  expect(within(card()).getByText(why)).toBeTruthy()
})

it.each([['提交没过', 'dispatch.changes.commit.fix'], ['合回撞上了', 'dispatch.thing.merge.conflictFix']] as const)('%s，发回去让它弄时到线：加过以后红字收走，结果和按钮还在', async (which, name) => {
  const { project, hit } = limited(), api = Object.assign(which === '提交没过' ? bridge() : thingBridge(), { project })
  if (which === '提交没过') {
    api.result = { state: 'refused', detail: '检查没过' }
    await open(api)
    fireEvent.click(commitButton()); await settle()
  } else {
    await openThing(api)
    api.merges.push({ state: 'conflict', paths: ['a.ts'] })
    fireEvent.click(mergeButton()); await settle()
  }
  api.said = 'limit'
  fireEvent.click(within(card()).getByRole('button', { name: t(name) })); await settle()
  await hit(true)
  expect(within(card()).getByText(t('dispatch.aside.limit'))).toBeTruthy()
  await hit(false)
  expect(within(card()).queryByText(t('dispatch.aside.limit'))).toBeNull()
  expect(within(card()).getByRole('button', { name: t(name) })).toBeTruthy()
})

it('检查时对那件事说话：写明正在检查，字和附件都还在说话框里', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  api.attach.mockImplementation(async (_key, file) => ({ id: 'f1', name: file.name, kind: 'file', size: file.size }))
  await openThing(api, false)
  fireEvent.click(block('改结算页').getByRole('button', { name: t('dispatch.block.talk') })); await settle()
  const say = () => screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement
  fireEvent.paste(say(), { clipboardData: { files: [new File(['a'], '图.png')], types: ['Files'] } }); await settle()
  fireEvent.change(say(), { target: { value: '再改一处' } })
  api.said = 'checking'
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.say.send') })); await settle()
  expect(screen.getByText(t('dispatch.say.checking'))).toBeTruthy()
  expect(say().value).toBe('再改一处')
  expect(screen.getByText('图.png')).toBeTruthy()
})

it('把带好的字放进说话框：光标在最后，接着往下打', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  await openThing(api)
  api.merges.push({ state: 'check', why: 'failed', detail: '首页少了标题' })
  fireEvent.click(mergeButton()); await settle()
  fireEvent.click(within(card()).getByRole('button', { name: t('project.check.fix') })); await settle()
  const box = screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement
  expect(box.value).toContain('首页少了标题')
  expect(document.activeElement).toBe(box)
  expect([box.selectionStart, box.selectionEnd]).toEqual([box.value.length, box.value.length])
})

it('看结果时替他填的话，那一阶段通过后清掉，说给谁也不留着', async () => {
  let step = 0, tell = () => {}
  const aim = { id: 't1', key: '网店', task: 't1', look: false, seen: [] }, text = '还要改：能筛选'
  const api = Object.assign(bridge(), { project: projectOf(() => ({ ...plainProject, stage: { state: 'doing', step, passed: [] } }), { onChange: listener => { tell = listener; return () => {} }, drafts: async () => [{ root: '网店', text, aside: true, quoted: [[0, text.length]], filled: { text, step: 0 }, aim, files: [] }] }) })
  await open(api, false)
  const box = () => screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement, to = () => (screen.getByRole('combobox', { name: t('dispatch.sayTo') }) as HTMLSelectElement).value
  expect([box().value, to()]).toEqual([text, 't1'])
  step = 1; act(() => tell()); await settle()
  expect([box().value, to()]).toEqual(['', ''])
})

it('项目里这些文件有没提交的改动：给个按钮直接去看项目的改动', async () => {
  const api = thingBridge()
  await openThing(api)
  api.merges.push({ state: 'overlap', paths: ['src/cart/price.ts'] })
  fireEvent.click(mergeButton()); await settle()
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.overlapGo') })); await settle()
  expect(api.changes).toHaveBeenLastCalledWith('网店')
  expect(list().getAllByRole('region')).toHaveLength(2)
  expect(commitButton()).toBeTruthy()
  expect(within(card()).queryByRole('button', { name: /^合回项目/u })).toBeNull()
})

it('项目自己的检查没过：原样给出检查的话，能一键发回这件事去修', async () => {
  const api = thingBridge()
  await openThing(api)
  const detail = 'lint 没过：\nsrc/cart/price.ts:2 少了分号'
  api.merges.push({ state: 'refused', detail })
  fireEvent.click(mergeButton()); await settle()
  expect(outcome()!.querySelector('pre')!.textContent).toBe(detail)
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.thing.merge.refusedFix') })); await settle()
  expect(api.say).toHaveBeenLastCalledWith('网店#1', mergeRefusedText(detail, t), undefined, undefined, false, '', 't1', expect.any(String))
  expect(mergeRefusedText('x'.repeat(maxGroupText * 2), t).length).toBeLessThanOrEqual(maxGroupText)
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
})

it('密码文件的确认只对当时那一版清单有效：清单变了提示收起，要重新点合回；迟到的旧结果也不能拿来确认新的', async () => {
  const api = thingBridge()
  await openThing(api)
  const confirm = () => within(card()).queryByRole('button', { name: t('dispatch.thing.merge.secretGo') })
  const refresh = async (stamp: string) => { api.byKey['网店#1'] = snapshot([thingPlace(stamp)]); fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.refresh') })); await settle() }
  // 名单完整列出，不截到 20 个。
  const many = Array.from({ length: 25 }, (_, index) => `keys/k${index}.pem`)
  api.merges.push({ state: 'secret', paths: many })
  fireEvent.click(mergeButton()); await settle()
  expect(mergePaths()).toEqual(many)
  expect(confirm()).toBeTruthy()
  // 清单换了一版：提示收起，没有确认按钮，只能重新点合回。
  await refresh('t2')
  expect(outcome()).toBeNull()
  expect(confirm()).toBeNull()
  expect(api.mergeThing).toHaveBeenCalledTimes(1)
  // 合回还没回来清单就变了：回来的名单说的是旧的那版，不显示、不能确认。
  let late!: (result: MergeResult) => void
  api.mergeThing.mockImplementationOnce(() => new Promise(resolve => { late = resolve }))
  fireEvent.click(mergeButton())
  await refresh('t3')
  await act(async () => { late({ state: 'secret', paths: ['.env'] }) })
  expect(outcome()).toBeNull()
  expect(confirm()).toBeNull()
  // 重新点，拿到这一版的名单，确认带的是这一版。
  api.merges.push({ state: 'secret', paths: ['.env'] })
  fireEvent.click(mergeButton()); await settle()
  fireEvent.click(confirm()!); await settle()
  expect(api.mergeThing).toHaveBeenLastCalledWith('网店#1', 't3', '改结算页', true)
})

it.each(['dropped', 'merged'] as const)('不是他点「不要了」收尾的（%s）：看改动里没发的意见放到项目说话框上面，写一半的也在，放回去就能发', async how => {
  const api = thingBridge()
  await openThing(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  fireEvent.click(lineButton('export function price(cart) {'))
  fireEvent.change(editor(), { target: { value: '@Codex 写到一半' } })
  api.list = api.list.map(item => item.thing ? { ...item, thing: { ...item.thing, state: how } } : item)
  await tick(DISPATCH_REFRESH_MS)
  expect([unsentChanges('网店#1'), unsentChanges('网店')]).toEqual([0, 0])
  const why = t('dispatch.changes.moved', { title: '改结算页', n: 2 })
  expect(screen.getByText(why)).toBeTruthy()
  const box = screen.getByRole('group', { name: t('dispatch.unsent.title') }), lost = within(box)
  expect(lost.getByText(t('dispatch.changes.movedHere', { title: '改结算页', n: 2 }))).toBeTruthy()
  // 不是出错，不用报错的红色。
  expect(box.dataset.lost).toBe('moved')
  fireEvent.click(lost.getByRole('button', { name: t('dispatch.unsent.back') })); await settle()
  const said = (screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement).value
  for (const part of ['src/cart/price.ts', '原文：return cart.total - cart.coupon', '意见：优惠券不能减成负数', '意见：@Codex 写到一半']) expect(said).toContain(part)
  // 副本已经没了，不再提它的位置。
  expect(said).not.toContain(copy)
  fireEvent.click(screen.getByRole('button', { name: /^发送/u })); await settle()
  // 是新的一件；点名派活只看他亲手写的。
  expect(api.say.mock.calls).toEqual([['网店', said, undefined, undefined, false, '优惠券不能减成负数\n@Codex 写到一半', 'new', expect.any(String)]])
  // 只移一次。
  await tick(DISPATCH_REFRESH_MS)
  expect(screen.queryByRole('group', { name: t('dispatch.unsent.title') })).toBeNull()
})

it.each(['放回输入框', '不要了'] as const)('收尾后移到说话框上面的意见，没点以前重开还在；点了「%s」才删掉存着的', async how => {
  const api = thingBridge(), disk = notesDisk(), lost = () => screen.queryByRole('group', { name: t('dispatch.unsent.title') })
  await openThing(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  api.list = api.list.map(item => item.thing ? { ...item, thing: { ...item.thing, state: 'merged' } } : item)
  await tick(DISPATCH_REFRESH_MS)
  expect(lost()).toBeTruthy()
  const next = disk.reopened()
  cleanup(); resetDispatchMemory()
  // 只打开群聊，没点进「看改动」。
  render(<DispatchPage bridge={Object.assign(api, { project: next.project })} initial={{ at: now, groups: api.list }} t={t} />); await settle()
  fireEvent.click(groupButton('网店')); await settle()
  expect(lost()!.textContent).toContain('优惠券不能减成负数')
  expect(next.saved.size).toBe(1)
  if (how === '不要了') fireEvent.click(within(lost()!).getByRole('button', { name: t('project.letter.drop') }))
  fireEvent.click(within(lost()!).getByRole('button', { name: how === '不要了' ? t('project.letter.dropYes') : t('dispatch.unsent.back') })); await settle()
  expect(lost()).toBeNull()
  expect(next.saved.size).toBe(0)
})

it('收尾后的意见放回输入框，字没存上：存着的那份不删，重开还在', async () => {
  const api = thingBridge(), disk = notesDisk(), lost = () => screen.queryByRole('group', { name: t('dispatch.unsent.title') })
  const saveDraft = vi.fn(async () => false)
  await openThing(Object.assign(api, { project: { ...disk.project, saveDraft } }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  api.list = api.list.map(item => item.thing ? { ...item, thing: { ...item.thing, state: 'merged' } } : item)
  await tick(DISPATCH_REFRESH_MS)
  fireEvent.click(within(lost()!).getByRole('button', { name: t('dispatch.unsent.back') })); await settle()
  expect([lost(), disk.saved.size]).toEqual([null, 1])
  saveDraft.mockResolvedValue(true)
  fireEvent.change(screen.getByRole('textbox', { name: t('dispatch.say.label') }), { target: { value: '优惠券不能减成负数，改一下' } }); await tick(600)
  expect(disk.saved.size).toBe(0)
})

it('看改动里发意见，不知道送到没有：原样再点沿用原来的编号，送到后把存着的一起清；改过字的换新编号', async () => {
  const clearLetter = vi.fn(async () => true), api = Object.assign(bridge(), { project: projectOf(() => plainProject, { clearLetter }) })
  await open(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '不能减成负数')
  const id = (n: number) => api.say.mock.calls[n]![7]!
  api.say.mockRejectedValueOnce(new Error('断了'))
  fireEvent.click(sendButton()); await settle()
  expect(pendingNotes('网店')).toHaveLength(1)
  api.say.mockRejectedValueOnce(new Error('断了'))
  fireEvent.click(sendButton()); await settle()
  expect(id(1)).toBe(id(0))
  expect(clearLetter).not.toHaveBeenCalled()
  await writeNote('export function price(cart) {', '再加一条')
  api.say.mockRejectedValueOnce(new Error('断了'))
  fireEvent.click(sendButton()); await settle()
  expect(id(2)).not.toBe(id(0))
  fireEvent.click(sendButton()); await settle()
  expect(id(3)).toBe(id(2))
  expect(clearLetter.mock.calls).toEqual([['网店', id(2)]])
  expect(pendingNotes('网店')).toHaveLength(0)
})

it('重开以后再发同样的意见：照后台存着的那份认出原来的编号', async () => {
  const letters: ProjectSnapshot['letters'] = [], clearLetter = vi.fn(async () => true), api = Object.assign(bridge(), { project: projectOf(() => ({ ...plainProject, letters: [...letters] }), { clearLetter }) })
  const note = async () => { fireEvent.click(fileButton('src/cart/price.ts')); await settle(); await writeNote('return cart.total - cart.coupon', '不能减成负数') }
  await open(api); await note()
  api.say.mockRejectedValueOnce(new Error('断了'))
  fireEvent.click(sendButton()); await settle()
  const [key, text, , , , named, task, id] = api.say.mock.calls[0]!
  letters.push({ id: id!, key, text, named: named!, unsure: true, ...(task !== undefined && { task }) })
  cleanup(); resetDispatchMemory()
  await open(api); await note()
  fireEvent.click(sendButton()); await settle()
  expect(api.say.mock.calls.at(-1)![7]).toBe(id)
  expect(clearLetter).toHaveBeenCalledWith('网店', id)
})

it('同意步骤时步骤已经变了：重新合一次，把最新的步骤给他看，不替他同意', async () => {
  const agreeCommands = vi.fn(async () => ({ state: 'changed' as const })), api = Object.assign(thingBridge(), { project: projectOf(() => plainProject, { agreeCommands }) })
  const commands = (digest: string, say: string) => ({ digest, items: [{ kind: 'check' as const, say, run: say, agreed: false }] })
  await openThing(api)
  api.merges.push({ state: 'commands', commands: commands('s1', '走一遍') })
  fireEvent.click(mergeButton()); await settle()
  api.merges.push({ state: 'commands', commands: commands('s2', '走两遍') })
  fireEvent.click(within(card()).getByRole('button', { name: '可以，用这一份，接着合回' })); await settle()
  expect([api.mergeThing.mock.calls.length, agreeCommands.mock.calls.length]).toEqual([2, 1])
  expect(within(card()).getByText('走两遍')).toBeTruthy()
  expect(within(card()).getByText(t('project.commands.moved.late'))).toBe(document.activeElement)
})

it('意见正在发的时候副本收尾：先不动，没发成再放到项目说话框上面', async () => {
  const api = thingBridge()
  await openThing(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  let fail = (_: 'failed') => {}
  api.say.mockImplementationOnce(() => new Promise(resolve => { fail = resolve }))
  fireEvent.click(sendButton()); await settle()
  api.list = api.list.map(item => item.thing ? { ...item, thing: { ...item.thing, state: 'dropped' } } : item)
  await tick(DISPATCH_REFRESH_MS)
  expect([unsentChanges('网店#1'), screen.queryByRole('group', { name: t('dispatch.unsent.title') })]).toEqual([1, null])
  await act(async () => { fail('failed') })
  await tick(DISPATCH_REFRESH_MS)
  expect([unsentChanges('网店#1'), screen.getAllByRole('group', { name: t('dispatch.unsent.title') }).length]).toEqual([0, 1])
})

it('点了「不要了」：看改动里没发的意见一起丢；等删的时候进了它的「看改动」，删好后回到群里，不会打开整个项目的改动', async () => {
  const api = thingBridge()
  await openThing(api)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '优惠券不能减成负数')
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.thing.changes.back') })); await settle()
  let done = (_: true) => {}
  api.dropThing.mockImplementationOnce(() => new Promise(resolve => { done = resolve }))
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.thing.dropLabel', { title: '改结算页' }) })); await settle()
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: t('dispatch.thing.dropYes') })); await settle()
  fireEvent.click(block('改结算页').getByRole('button', { name: /^看改动/u })); await settle()
  api.changes.mockClear()
  await act(async () => { done(true) }); await settle()
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
  expect(screen.getByRole('textbox', { name: t('dispatch.say.label') })).toBeTruthy()
  expect(api.changes).not.toHaveBeenCalledWith('网店')
  expect([unsentChanges('网店#1'), screen.queryByRole('group', { name: t('dispatch.unsent.title') })]).toEqual([0, null])
})

it('这件事还有没发的意见或写了一半的意见时不能合回，说明先发回去改或删掉', async () => {
  const api = thingBridge()
  await openThing(api)
  const why = () => document.getElementById(mergeButton().getAttribute('aria-describedby')!)!.textContent
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  // 写了一半还没记下。
  fireEvent.click(lineButton('return cart.total - cart.coupon'))
  fireEvent.change(editor(), { target: { value: '优惠券不能减成负数' } })
  expect(mergeButton().disabled).toBe(true)
  expect(why()).toBe(t('dispatch.thing.merge.notes'))
  // 记下了、还没发。
  fireEvent.click(body().getByRole('button', { name: t('dispatch.changes.note.save') })); await settle()
  expect(mergeButton().disabled).toBe(true)
  expect(why()).toBe(t('dispatch.thing.merge.notes'))
  fireEvent.click(mergeButton())
  expect(api.mergeThing).not.toHaveBeenCalled()
  // 发回去以后就能合了。
  fireEvent.click(sendButton()); await settle()
  fireEvent.click(block('改结算页').getByRole('button', { name: /^看改动/u })); await settle()
  expect(mergeButton().disabled).toBe(false)
  expect(why()).toBe(t('dispatch.thing.merge.local'))
})

it('发回去的冲突说明不超过一句话的上限：只列放得下的完整路径，后面写还有几个', () => {
  const long = Array.from({ length: 20 }, (_, index) => `src/${'很长的目录/'.repeat(120)}f${index}.ts`)
  const text = conflictText(long, t)
  expect(text.length).toBeLessThanOrEqual(maxGroupText)
  const listed = text.split('\n').filter(line => line.startsWith('- ')).map(line => line.slice(2))
  expect(listed.length).toBeGreaterThan(0)
  expect(listed.length).toBeLessThan(long.length)
  expect(listed).toEqual(long.slice(0, listed.length))
  expect(text.endsWith(`还有 ${long.length - listed.length} 个文件没列出来`)).toBe(true)
  // 一条都放不下时也不超：只写有几个。
  const huge = [`src/${'x'.repeat(maxGroupText)}.ts`, 'b.ts']
  expect(conflictText(huge, t).length).toBeLessThanOrEqual(maxGroupText)
  expect(conflictText(huge, t).endsWith('还有 2 个文件没列出来')).toBe(true)
  // 放得下的照旧全列。
  expect(conflictText(['a.ts', 'b.ts'], t)).toContain('- a.ts\n- b.ts')
})

it('代码、路径、提交标题和检查报错原样发出去，点名派活只看他亲手写的意见', async () => {
  const line: ChangeLine = { kind: 'added', text: "import ui from '@codex/ui'", now: 3 }
  const base: ChangeNote = { id: 'n', place: '/x/@codex', branch: '@antigravity', commit: { sha: 'a'.repeat(40), title: '给 @Codex 改' }, path: 'node_modules/@codex/a.ts', line, text: '改掉' }
  for (const part of ['/x/@codex', '@antigravity', '给 @Codex 改', 'node_modules/@codex/a.ts', "import ui from '@codex/ui'"]) expect(notesText([base], t)).toContain(part)
  expect(refusedText({ id: main, main: true }, "Cannot find '@codex/ui'", t)).toContain("'@codex/ui'")
  expect(conflictText(['@codex/a.ts'], t)).toContain('- @codex/a.ts'); expect(mergeRefusedText('@antigravity 包', t)).toContain('@antigravity 包')
  expect(mentions(ownWords([base]))).toEqual([]); expect(mentions(ownWords([base, { ...base, text: '让 @codex 改' }]))).toEqual(['codex'])
  const api = bridge()
  await open(api); fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '让 @codex 改'); fireEvent.click(sendButton()); await settle()
  expect(api.say.mock.calls[0]![5]).toBe('让 @codex 改')
})

it('群里有事等他定时，「发回去改」不发，意见留着；答完就能发', async () => {
  const api = bridge()
  await open(api); fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '不能减成负数')
  api.chats.get('网店')!.messages.push({ id: 'q', at: now, from: 'claude', kind: 'ask', text: '红还是蓝？', options: ['红', '蓝'] })
  fireEvent.click(sendButton()); await settle()
  expect(api.say).not.toHaveBeenCalled(); expect(pendingNotes('网店')).toHaveLength(1)
  await tick(6000)
  expect(sendButton().disabled).toBe(true); expect(within(card()).getByText(new RegExp(t('dispatch.say.held'), 'u'))).toBeTruthy()
  api.chats.get('网店')!.messages.push({ id: 'a', at: now, from: 'me', kind: 'say', text: '红' }); await tick(6000)
  fireEvent.click(sendButton()); await settle()
  expect(api.say).toHaveBeenCalledTimes(1)
})

it('同一个群的两件事各记各的意见和没提交上的结果：分开发、分开算，不串到另一件；群头的入口算全群的', async () => {
  const api = bridge({ chat: { tasks: ['b', 'a'].map((id, index) => ({ id, goal: id === 'a' ? '做甲' : '做乙', state: 'done' as const, steps: [], results: [], startedAt: now - (20 - index) * min, lastAt: now - index * min })),
    messages: [{ id: 'a', at: now - 20 * min, from: 'me', kind: 'say', text: '做甲' }, { id: 'a2', at: now - 19 * min, from: 'claude', kind: 'summary', text: '甲好了' }, { id: 'b', at: now - 10 * min, from: 'me', kind: 'say', text: '做乙', task: 'new' }, { id: 'b2', at: now - 9 * min, from: 'claude', kind: 'summary', text: '乙好了' }] } })
  await open(api, false)
  const into = async (title: string) => {
    const row = screen.queryAllByRole('button', { expanded: false }).find(one => one.querySelector('b')?.textContent === title)
    if (row) { fireEvent.click(row); await settle() }
    fireEvent.click(block(title).getByRole('button', { name: t('dispatch.changes') })); await settle()
  }
  const leave = async () => { fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.back') })); await settle() }
  const counted = (box: HTMLElement) => within(box).queryByRole('img', { name: /条意见/u })?.textContent
  await into('做甲')
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '甲：优惠券不能减成负数')
  api.result = { state: 'refused', detail: '检查没过' }
  fireEvent.click(commitButton()); await settle()
  expect(within(card()).getByRole('button', { name: t('dispatch.changes.commit.fix') })).toBeTruthy()
  await leave()
  await into('做乙')
  expect(within(card()).queryByRole('button', { name: t('dispatch.changes.commit.fix') })).toBeNull()
  expect(within(card()).queryByRole('button', { name: t('dispatch.changes.notes', { n: 1 }) })).toBeNull()
  // 甲提了意见的文件，在乙这里也默认不带进提交。
  expect(picks().find(box => box.getAttribute('aria-label')!.includes('price.ts'))!.checked).toBe(false)
  await writeNote('}', '乙：补个空行')
  await leave()
  expect([counted(screen.getByRole('region', { name: '做甲' })), counted(screen.getByRole('region', { name: '做乙' })), counted(menu()!)]).toEqual(['1', '1', '2'])
  expect(pendingNotes('网店')).toHaveLength(2)
  await into('做乙')
  fireEvent.click(sendButton()); await settle()
  expect([api.say.mock.calls[0]![6], api.say.mock.calls[0]![1].includes('乙：补个空行'), api.say.mock.calls[0]![1].includes('甲：')]).toEqual(['b', true, false])
  expect(pendingNotes('网店').map(note => note.text)).toEqual(['甲：优惠券不能减成负数'])
  // 甲那边文件又变了，不管从哪件进来，核对都算到它头上。
  api.texts.set(fileKey(main, 'src/cart/price.ts'), { hunks: [[same(1, 'export function price(cart) {')]] })
  await into('做乙')
  expect(pendingNotes('网店')[0]!.stale).toBe('line')
})

/** 关掉再打开监控台：记在页面里的全没了，只剩存着的那些。 */
async function reopen(api: Api, disk: ReturnType<typeof notesDisk>, into = true) {
  const next = disk.reopened()
  cleanup(); resetDispatchMemory()
  await open(Object.assign(api, { project: next.project }), into)
  return next
}

it.each(quits)('没发的意见、写了一半的意见和提交说明，%s后重开都在：不抢焦点，不多发一句话', async (_, quit) => {
  const api = bridge(), disk = notesDisk()
  api.texts.set(fileKey(main, 'src/cart/coupon.ts'), { hunks: [[added(1, 'export const off = 5')]] })
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  await writeNote('export const off = 5', '改成 10')
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  fireEvent.click(lineButton('return cart.total - cart.coupon')); fireEvent.change(editor(), { target: { value: '不能减成负' } })
  fireEvent.change(place(/^主文件夹/u).getByRole('textbox'), { target: { value: '优惠券第一版' } })
  await act(async () => { await quit() })
  await reopen(api, disk)
  expect(pendingNotes('网店').map(note => note.text)).toEqual(['改成 10'])
  expect((place(/^主文件夹/u).getByRole('textbox') as HTMLTextAreaElement).value).toBe('优惠券第一版')
  // 写了一半的那条开着、字在，焦点不在框里；点过去看才放进去。
  expect(editor().value).toBe('不能减成负')
  expect(document.activeElement).not.toBe(editor())
  expect(unsentChanges('网店')).toBe(2)
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  expect(body().getByText('改成 10')).toBeTruthy()
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  expect(document.activeElement).toBe(editor())
  expect(api.say).not.toHaveBeenCalled()
})

it('重开后不用点进「看改动」，「更多」里就有没发的条数', async () => {
  const api = Object.assign(bridge(), { project: notesDisk({ 'changes:网店': { sides: [{ from: '', notes: [{ id: 'a', place: main, path: 'src/cart/price.ts', text: '不能减成负数' }], drafts: [], says: [] }] } }).project })
  render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />); await settle()
  expect(unsentChanges('网店')).toBe(1)
})

it('重开后停在清单上：写了一半的那条就算在选着的文件里，窄窗口也说得出在哪、点得过去', async () => {
  const api = bridge(), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  fireEvent.click(lineButton('return cart.total - cart.coupon')); fireEvent.change(editor(), { target: { value: '不能减成负' } }); await tick(500)
  await reopen(api, disk)
  const hint = () => within(card()).queryByText(t('dispatch.changes.draft'))
  expect(hint()?.dataset.narrow).toBe('')
  fireEvent.click(within(hint()!).getByRole('button', { name: 'price.ts' })); await settle()
  expect([editor().value, hint()]).toEqual(['不能减成负', null])
})

it('意见发出去以后马上删掉存着的，重开不会再出现；没发成的还在', async () => {
  const api = bridge(), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '不能减成负数')
  api.said = 'failed'
  fireEvent.click(sendButton()); await tick(500)
  expect(disk.saved.size).toBe(1)
  api.said = 'ok'
  fireEvent.click(sendButton()); await settle()
  expect(disk.saved.size).toBe(0)
  const next = await reopen(api, disk)
  expect(unsentChanges('网店')).toBe(0)
  expect(next.project.saveNote).not.toHaveBeenCalled()
})

it('重开后意见说的那一行变了、文件不在了：意见都留着，写明原来在哪，由他发或删', async () => {
  const api = bridge(), disk = notesDisk()
  api.texts.set(fileKey(main, 'src/cart/coupon.ts'), { hunks: [[added(1, 'export const off = 5')]] })
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '不能减成负数')
  fireEvent.click(fileButton('src/cart/coupon.ts')); await settle()
  fireEvent.click(lineButton('export const off = 5')); fireEvent.change(editor(), { target: { value: '改成 10' } })
  await tick(500)
  api.texts.set(fileKey(main, 'src/cart/price.ts'), { hunks: [[added(2, '  return 0')]] })
  api.texts.set(fileKey(main, 'src/cart/coupon.ts'), null)
  api.snap = snapshot(places().map(item => item.id === main ? { ...item, files: item.files.filter(one => one.path !== 'src/cart/coupon.ts') } : item))
  await reopen(api, disk)
  fireEvent.click(within(card()).getByRole('button', { name: t('dispatch.changes.notes', { n: 1 }) }))
  const pile = within(within(card()).getByRole('list', { name: t('dispatch.changes.notes', { n: 1 }) }))
  expect(pile.getByText('不能减成负数')).toBeTruthy()
  expect(pile.getByText(t('dispatch.changes.note.at', { n: 2 }))).toBeTruthy()
  expect(pile.getByText(t('dispatch.changes.note.stale.line'))).toBeTruthy()
  // 写了一半的那条，文件已经不在改动里：点过去，原来在第几行、那一行写的什么都还看得到。
  fireEvent.click(within(card()).getByRole('button', { name: 'coupon.ts' })); await settle()
  expect(editor().value).toBe('改成 10')
  expect(body().getByText(t('dispatch.changes.note.at', { n: 1 }))).toBeTruthy()
  expect(body().getByText('export const off = 5')).toBeTruthy()
})

it.each([
  ['整份不对', { sides: '坏的' }], ['每一项都不对', { sides: [null, { from: 3 }, { from: 'new', notes: [{ id: 1 }, { id: 'a', place: main, path: 'src/cart/price.ts', text: '行不对', line: { kind: 'added' } }], drafts: [7, { text: '没有文件' }], says: [{ place: 2 }] }] }],
])('存着的意见坏了（%s），页面照常打开、照常写', async (_, value) => {
  const api = bridge()
  await open(Object.assign(api, { project: notesDisk({ 'changes:网店': value }).project }))
  expect(unsentChanges('网店')).toBe(0)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '不能减成负数')
  expect(unsentChanges('网店')).toBe(1)
})

it('意见没存上，就在那个框里写明；存上了收起', async () => {
  const api = bridge(), disk = notesDisk()
  disk.broken = true
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  fireEvent.click(lineButton('return cart.total - cart.coupon')); fireEvent.change(editor(), { target: { value: '不能' } }); await tick(500)
  expect(within(editor().closest('form')!).getByRole('alert').textContent).toBe('这几个字没存上，关掉监控台会没有。')
  fireEvent.click(body().getByRole('button', { name: t('dispatch.changes.note.save') })); await tick(500)
  expect(within(card()).getAllByText(t('dispatch.notes.lost'))).toHaveLength(1)
  disk.broken = false
  await writeNote('export function price(cart) {', '加个说明'); await tick(500)
  expect(within(card()).queryByText(t('dispatch.notes.lost'))).toBeNull()
  expect(disk.saved.size).toBe(1)
})

it('像存密码的文件，那一行的原文不存盘；重开后意见还在，请他再看一眼', async () => {
  const api = bridge(), disk = notesDisk()
  api.texts.set(fileKey(main, '.env'), { hunks: [[added(1, 'TOKEN=abc123'), added(2, 'PORT=80')]] })
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('.env')); await settle()
  await writeNote('TOKEN=abc123', '换个写法')
  fireEvent.click(lineButton('TOKEN=abc123')); fireEvent.change(editor(), { target: { value: '换个写法吧' } }); await tick(500)
  expect(JSON.stringify([...disk.saved])).toContain('换个写法吧')
  expect(JSON.stringify([...disk.saved])).not.toContain('abc123')
  await reopen(api, disk)
  expect(pendingNotes('网店').map(note => [note.text, note.line?.now, note.stale])).toEqual([['换个写法', 1, 'line']])
})

it('重开后新写的意见不会和以前的撞编号', async () => {
  const api = bridge(), disk = notesDisk()
  await open(Object.assign(api, { project: disk.project }))
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('return cart.total - cart.coupon', '第一条'); await tick(500)
  await reopen(api, disk)
  fireEvent.click(fileButton('src/cart/price.ts')); await settle()
  await writeNote('export function price(cart) {', '第二条')
  expect(new Set(pendingNotes('网店').map(note => note.id)).size).toBe(2)
})

it('点了「不要了」的那件，存着的意见一起删', async () => {
  const api = bridge(), disk = notesDisk({ 'changes:网店#1': { sides: [{ from: '', notes: [{ id: 'a', place: main, path: 'src/cart/price.ts', text: '不能减成负数' }], drafts: [], says: [] }] } })
  await open(Object.assign(api, { project: disk.project }))
  expect(unsentChanges('网店#1')).toBe(1)
  await act(async () => { forgetChanges('网店#1') })
  expect(disk.saved.size).toBe(0)
})

it('合回前的检查被他自己停下是普通提示；没通过、没跑起来和跑太久才用红', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  await openThing(api)
  const seen: unknown[] = []
  for (const why of ['stopped', 'failed', 'unrun', 'timeout'] as const) {
    api.merges.push({ state: 'check', why, detail: '' })
    fireEvent.click(mergeButton()); await settle()
    const node = screen.getByText(t(`project.check.${why}`)).closest<HTMLElement>('[data-s]')!
    seen.push([why, node.dataset.s, node.getAttribute('role')])
  }
  expect(seen).toEqual([['stopped', 'calm', 'status'], ['failed', 'refused', 'alert'], ['unrun', 'refused', 'alert'], ['timeout', 'refused', 'alert']])
})

it.each([['stopped', ''], ['failed', undefined], ['unrun', undefined], ['timeout', undefined]] as const)('重开以后写在那件事上的合回没成（%s）：自己停下的不用红框', async (why, calm) => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => plainProject) })
  for (const info of api.list) if (info.thing) (info.thing as { unmerged?: string }).unmerged = why
  render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  fireEvent.click(groupButton('网店')); await settle()
  expect(document.querySelector<HTMLElement>('[data-unmerged]')!.dataset.calm).toBe(calm)
})

it('没送到的那句点「不要了」先问一次，焦点在「留着」上；点了留着原话还在', async () => {
  const api = Object.assign(thingBridge(), { project: projectOf(() => ({ ...plainProject, letters: [{ id: '信', text: '没送到的话' }] })) })
  render(<DispatchPage bridge={api} initial={{ at: now, groups: api.list }} t={t} />)
  await settle()
  fireEvent.click(groupButton('网店')); await settle()
  fireEvent.click(screen.getByRole('button', { name: t('project.letter.drop') }))
  expect(document.activeElement?.textContent).toBe(t('project.letter.keep'))
  fireEvent.click(screen.getByRole('button', { name: t('project.letter.keep') }))
  expect(screen.getByText('没送到的话')).toBeTruthy()
  expect(screen.queryByRole('button', { name: t('project.letter.dropYes') })).toBeNull()
})
