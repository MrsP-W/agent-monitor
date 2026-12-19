// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { maxChangeLines, type ChangeFile, type ChangeLine, type ChangePlace, type ChangesSnapshot, type ChangeText, type CommitResult } from '../../src/shared/changes.ts'
import { maxGroupText, type DispatchBridge, type DispatchRun, type GroupChat, type GroupInfo, type GroupSay } from '../../src/shared/dispatch.ts'
import { pendingNotes } from '../../src/renderer/workbench/DispatchChanges.tsx'
import { DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { fileKey, notesText, notesTooLong, refusedText, settleFiles, settleNotes, type ChangeNote } from '../../src/renderer/workbench/monitor/changes-view.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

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
    result: undefined as CommitResult | undefined, said: 'ok' as GroupSay,
    groups: vi.fn<DispatchBridge['groups']>(async () => ({ at: Date.now(), groups })),
    board: vi.fn<DispatchBridge['board']>(async () => ({ at: Date.now(), items: [] })),
    chat: vi.fn<DispatchBridge['chat']>(async key => { const chat = chats.get(key); return chat ? { ...chat, messages: [...chat.messages] } : null }),
    say: vi.fn<DispatchBridge['say']>(async (key, text, _ask, _files, look) => { if (api.said === 'ok') chats.get(key)!.messages.push({ id: `m${chats.get(key)!.messages.length}`, at: Date.now(), from: 'me', kind: 'say', text, ...look && { look: true as const } }); return api.said }),
    attach: vi.fn<DispatchBridge['attach']>(async () => 'failed'), preview: vi.fn<DispatchBridge['preview']>(async () => null), openResult: vi.fn<DispatchBridge['openResult']>(async () => true),
    openFile: vi.fn<DispatchBridge['openFile']>(async () => true), discard: vi.fn<DispatchBridge['discard']>(async () => true), listen: vi.fn<DispatchBridge['listen']>(async () => 'failed'),
    stopListening: vi.fn<DispatchBridge['stopListening']>(async () => 'failed'), onHearing: vi.fn<DispatchBridge['onHearing']>(() => () => {}), halt: vi.fn<DispatchBridge['halt']>(async () => true),
    compact: vi.fn<DispatchBridge['compact']>(async () => 'ok'), addFolder: vi.fn<DispatchBridge['addFolder']>(async () => null), roles: vi.fn<DispatchBridge['roles']>(async () => null), setRole: vi.fn<DispatchBridge['setRole']>(async () => null),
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
const entry = () => screen.queryByRole('button', { name: t('dispatch.changes') })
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
  expect(picks().map(box => box.checked)).toEqual([false, true, false, true, true])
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
    `1. 主文件夹 ${main}（分支 main），还没提交的改动，src/cart/price.ts，第 2 行\n   这一行：return cart.total - cart.coupon\n   意见：优惠券不能减成负数`,
    `2. 主文件夹 ${main}（分支 main），提交 aaa111bbb222「结算页加优惠券」，src/pay/page.tsx，整个文件\n   意见：按钮文字太长`,
  ].join('\n\n'))
  expect(screen.queryByRole('region', { name: t('dispatch.changes') })).toBeNull()
  expect((screen.getByRole('textbox', { name: t('dispatch.say.label') }) as HTMLTextAreaElement).value).toBe('草稿')
  expect(screen.getAllByRole('article').at(-1)!.textContent).toContain('优惠券不能减成负数')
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
  expect(text).toContain(`1. 工作树 ${tree}（分支 coupon-ui），还没提交的改动，a.ts，改之前的第 8 行（这一行已删掉）\n   这一行：旧的一行\n   意见：改一下`)
  expect(text).toContain(`2. 工作树 /x/detached，还没提交的改动，a.ts，第 3 行（写意见之后这一行又变过）\n   这一行：${'y'.repeat(300)}…\n`)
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
  const next = settleNotes(notes, id, text)
  expect(next.map(note => [note.line?.now, note.stale])).toEqual([[2, undefined], [7, undefined], [9, 'line'], [1, undefined]])
  expect(settleNotes(next, id, text)).toBe(next)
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
  for (const state of ['busy', 'identity', 'failed'] as const) {
    api.result = { state }
    fireEvent.click(commitButton()); await settle()
    expect(outcome().textContent).toBe(t(`dispatch.changes.commit.${state}`))
  }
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
  expect(text).toBe(`我点了提交，项目自己的检查没通过，请修好，修完告诉我。\n位置：主文件夹 ${main}（分支 main）\n检查最后说的是：\nerror TS2322: 类型不对\n检查没通过`)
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
  expect(picks().map(box => box.checked)).toEqual([false, true, false, true, true])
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
  expect(within(card()).getByRole('list', { name: '2 条意见' }).textContent).toContain('文件已经不在改动里')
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
