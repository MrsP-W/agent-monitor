// @vitest-environment jsdom
import { sendProblems } from '../../src/shared/rooms.ts'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { RoomsBridge, RoomAsk, RoomChat, RoomEntry, RoomSend, RoomTurn } from '../../src/shared/rooms.ts'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const lead = { name: '总负责', kind: 'lead' as const, agent: 'claude' as const, duty: '拆事情' }
const post = (n: number): RoomEntry => ({ type: 'post', id: `p${n}`, at: n, text: `第${n}句` })
const said: RoomTurn = { type: 'turn', id: 't1', at: 1, member: '总负责', agent: 'claude', state: 'done', text: '做好了', steps: [], stepCount: 0, asked: [
  { id: 'q1', at: 1, kind: 'question', text: '要不要加粗？', options: ['加粗', '不加'], answer: '不加' },
  { id: 'q2', at: 1, kind: 'permit', text: '想运行一条命令', detail: 'npm run build', options: ['允许这一次'], answer: '允许这一次' }] }

let pages: Record<string, RoomEntry[]>, third = false, busy = 0, gate = Promise.resolve()
const shut = new Set<string>()
const hooks = new Set<(key: string) => void>(), tell = () => { for (const hook of hooks) hook('a') }
const bridge = () => ({
  list: async () => ({ at: 1, off: [], rooms: [...groups].map(({ key, name }) => ({ key, name, dir: '/x', members: [lead], reply: { mode: 'all' }, access: 'ask', phone: false,
    threads: [{ id: 'main', title: '主群', at: 1, working: 0, asks: 0, unread: false }, { id: 'side', title: '预约', ...shut.has('side') && { closed: true }, at: 1, working: busy, asks: 0, unread: false, draft: { text: '旧版没发的一句' } }, ...third ? [{ id: 'third', title: '还书', at: 1, working: 0, asks: 0, unread: false }] : []] })) }),
  read: async (key: string, thread: string, before?: string): Promise<RoomChat> => {
    const all = pages[thread] ?? [], end = before ? all.findIndex(one => one.id === before) : all.length
    return { key, thread, entries: all.slice(Math.max(0, end - 5), end), asks: [], more: end > 5, context: {} }
  },
  send: async (message: RoomSend) => { sent.push(message); return reply() },
  remove: async (key: string) => { removed.push(key); return true },
  newThread: async () => { await gate; return 'main' },
  closeThread: async (_key: string, thread: string, closed: boolean, stop: boolean) => { await gate; if (closed && busy && !stop) return 'busy'; if (closed) shut.add(thread); else shut.delete(thread); return true },
  steps: async () => [], find: async () => [], seen: async () => {}, items: async () => [], preview: async () => null, models: async () => ({ claude: [], codex: [], antigravity: [] }),
  onChange: (hook: (key: string) => void) => { hooks.add(hook); return () => { hooks.delete(hook) } },
}) as unknown as RoomsBridge
const talk = { onHearing: () => () => {} } as unknown as DispatchBridge
const show = async (key?: string, voice = talk) => {
  const { RoomsPage } = await import('../../src/renderer/workbench/rooms/Rooms.tsx')
  const view = render(<RoomsPage rooms={bridge()} voice={voice} arrival={key ? { key, n: 1 } : undefined} t={t} />)
  await waitFor(() => expect(view.container.querySelector('[data-entry]')).toBeTruthy())
  return view
}
const box = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: t('rooms.say') })

let sent: RoomSend[] = [], removed: string[] = [], groups: { key: string; name: string }[] = [], reply: () => Promise<{ state: string; to?: string[] }>
beforeEach(() => {
  shut.clear(); third = false; busy = 0; gate = Promise.resolve(); sent = []; removed = []; groups = [{ key: 'a', name: '小铺' }]; reply = async () => ({ state: 'failed' })
  vi.resetModules(); localStorage.clear()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('CSS', { escape: (text: string) => text })
  Element.prototype.scrollIntoView = () => {}
  pages = { main: [said], side: [post(1)] }
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('问过的和回答过的留在那一条里，不会答完就找不到', async () => {
  await show()
  expect(screen.getByText('要不要加粗？')).toBeTruthy()
  expect(screen.getByText(t('rooms.asked.answer', { text: '不加' }))).toBeTruthy()
  expect(screen.queryByText('npm run build')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.steps', { who: '总负责' }) }))
  expect(screen.getByText('npm run build')).toBeTruthy()
  expect(screen.getByText(t('rooms.asked.options', { text: '加粗；不加' }))).toBeTruthy()
})

it('点提醒直接到那个话题；旧版没发的字放回输入框，删掉以后不再冒出来', async () => {
  const view = await show('a#side')
  await waitFor(() => expect(box().value).toBe('旧版没发的一句'))
  fireEvent.change(box(), { target: { value: '' } })
  expect(box().value).toBe('')
  view.unmount()
  vi.resetModules()
  await show('a#side')
  expect(box().value).toBe('')
})

it('往前翻着的时候来了很多新消息，中间一条也不缺', async () => {
  pages.main = Array.from({ length: 12 }, (_, n) => post(n))
  const view = await show()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.earlier') }))
  const ids = () => [...view.container.querySelectorAll('[data-entry]')].map(one => one.getAttribute('data-entry'))
  await waitFor(() => expect(ids()).toHaveLength(10))
  for (const n of [12, 13, 14]) { pages.main = [...pages.main!, post(n)]; await act(async () => { tell(); await new Promise(done => setTimeout(done, 250)) }) }
  await waitFor(() => expect(ids().at(-1)).toBe('p14'))
  expect(ids()).toEqual(Array.from({ length: 13 }, (_, n) => `p${n + 2}`))
})

it('没发成的那句重开后附件、回复对象和编号都还在，再发还是同一句', async () => {
  const file = { id: 'f1', name: '样稿.png', kind: 'image', size: 3 }
  localStorage.setItem('dsh-monitor-room-drafts', JSON.stringify({ 'a\nmain': { text: '按这个做', files: [file], reply: { id: 't1', who: '总负责', member: '总负责', text: '做好了' } } }))
  const again = async () => { fireEvent.click(screen.getByRole('button', { name: t('rooms.say.send') })); await act(async () => { await Promise.resolve() }) }
  const view = await show()
  await again()
  view.unmount()
  vi.resetModules()
  await show()
  expect(screen.getByText('样稿.png')).toBeTruthy()
  await again()
  expect(sent).toHaveLength(2)
  expect(sent[1]).toEqual(sent[0])
  expect(sent[0]).toMatchObject({ text: '按这个做', files: ['f1'], reply: 't1' })
})

it('停下的能接着做；插话并进去以后，接的是没做完的那一段', async () => {
  pages.main = [{ ...said, id: 'a', state: 'stopped' }, { ...said, id: 'b', continued: 'a' }]
  await show()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.again') }))
  await waitFor(() => expect(sent).toHaveLength(1))
  expect(sent[0]!.retry).toBe('a')
})

it('旧群搬来的回答带着图片', async () => {
  pages.main = [{ ...said, id: 'a', files: [{ id: 'f1', name: '首页.png', kind: 'image', size: 3 }] }]
  await show()
  expect(await screen.findByTitle('首页.png')).toBeTruthy()
})

it('管理群开着时清单换了顺序，删的还是打开的那个群', async () => {
  groups = [{ key: 'a', name: '小铺' }, { key: 'b', name: '书店' }]
  await show()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.manage') }))
  fireEvent.click(screen.getByText(t('rooms.remove')))
  groups.reverse()
  await act(async () => { tell(); await new Promise(done => setTimeout(done, 500)) })
  expect(screen.getAllByRole('navigation')[0]!.textContent).toMatch(/书店.*小铺/u)
  fireEvent.click(screen.getByText(t('rooms.remove.sure')))
  await waitFor(() => expect(removed).toEqual(['a']))
})

it('上一句还没回音就切走再回来：不能重复发，回音到了也不清掉别的话题的字', async () => {
  let done = (_: { state: string; to: string[] }) => {}
  reply = () => new Promise(ok => { done = ok })
  await show()
  const send = () => screen.getByRole<HTMLButtonElement>('button', { name: t('rooms.say.send') })
  fireEvent.change(box(), { target: { value: '第一句' } })
  fireEvent.click(send())
  fireEvent.click(screen.getByRole('tab', { name: '预约' }))
  await waitFor(() => expect(box().value).toBe('旧版没发的一句'))
  fireEvent.click(screen.getByRole('tab', { name: '主群' }))
  await waitFor(() => expect(box().value).toBe('第一句'))
  expect(send().disabled).toBe(true)
  expect(box().readOnly).toBe(true)
  await act(async () => { done({ state: 'ok', to: [] }); await Promise.resolve() })
  expect(box().value).toBe('')
  fireEvent.click(screen.getByRole('tab', { name: '预约' }))
  await waitFor(() => expect(box().value).toBe('旧版没发的一句'))
})

it('主回合和插话都断了，两段都能接着做；接过的、之前做完的不再问，连点只发一次', async () => {
  let done = (_: { state: string; to: string[] }) => {}
  reply = () => new Promise(ok => { done = ok })
  const turn = (id: string, change: Partial<RoomTurn>): RoomTurn => ({ ...said, id, asked: undefined, ...change } as RoomTurn)
  pages.main = [turn('old', { state: 'failed' }), turn('ok', {}), turn('main', { state: 'failed' }), turn('taken', { state: 'failed', resumed: 'x' }), turn('steer', { state: 'failed' })]
  await show()
  const again = screen.getAllByRole<HTMLButtonElement>('button', { name: t('rooms.again') })
  expect(again).toHaveLength(2)
  fireEvent.click(again[0]!)
  fireEvent.click(again[0]!)
  expect(sent.map(one => one.retry)).toEqual(['main'])
  await act(async () => { done({ state: 'ok', to: [] }); await Promise.resolve() })
})

it('回复的岗位已经离群，先提醒，不改发给别人', async () => {
  localStorage.setItem('dsh-monitor-room-drafts', JSON.stringify({ 'a\nmain': { text: '这是表格', files: [], reply: { id: 't0', who: '乙', member: '乙', text: '做好了' } } }))
  await show()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.say.send') }))
  expect(screen.getByRole('alert').textContent).toBe(sendProblems.left)
  expect(sent).toEqual([])
})

it('左右两边都能收起来再打开，重开还记得；窄窗口只开关抽屉，不改他宽窗口时的选择', async () => {
  let wide = 1300
  const watchers: (() => void)[] = []
  vi.stubGlobal('ResizeObserver', class { constructor(private readonly hook: (list: unknown[]) => void) {} observe(node: Element) { if ('rooms' in (node as HTMLElement).dataset) { const tell = () => this.hook([{ contentRect: { width: wide } }]); watchers.push(tell); tell() } } unobserve() {} disconnect() {} })
  const click = (name: Parameters<typeof t>[0]) => fireEvent.click(screen.getByRole('button', { name: t(name) }))
  const state = () => { const { noList, noPanel, side } = document.querySelector<HTMLElement>('[data-rooms] > div')!.dataset; return { list: noList === undefined, panel: noPanel === undefined, side } }
  const view = await show()
  click('rooms.list.hide'); click('rooms.panel.hide')
  expect(state()).toEqual({ list: false, panel: false, side: undefined })
  view.unmount(); vi.resetModules()
  await show()
  expect(state()).toEqual({ list: false, panel: false, side: undefined })
  click('rooms.back'); click('rooms.panel')
  expect(state()).toEqual({ list: true, panel: true, side: undefined })
  act(() => { wide = 600; for (const tell of watchers) tell() })
  click('rooms.panel')
  expect(state().side).toBe('panel')
  click('rooms.panel.hide')
  expect(state()).toEqual({ list: true, panel: true, side: undefined })
  click('rooms.back'); click('rooms.list.hide')
  expect(state()).toEqual({ list: true, panel: true, side: undefined })
})

it('右边抽屉开着时收起左边，抽屉不跟着关', async () => {
  vi.stubGlobal('ResizeObserver', class { constructor(private readonly hook: (list: unknown[]) => void) {} observe(node: Element) { if ('rooms' in (node as HTMLElement).dataset) this.hook([{ contentRect: { width: 900 } }]) } unobserve() {} disconnect() {} })
  await show()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.panel') }))
  fireEvent.click(screen.getByRole('button', { name: t('rooms.list.hide') }))
  const { side, noList } = document.querySelector<HTMLElement>('[data-rooms] > div')!.dataset
  expect({ side, noList }).toEqual({ side: 'panel', noList: '' })
})

it('正在做时按原顺序显示，做完只显示结论，展开后过程话和步骤交错排列', async () => {
  const turn: RoomTurn = { ...said, state: 'running', text: '我先看。\n\n- 保留这一项\n\n我再查。\n\n已通过。',
    progress: [{ paragraph: 0, beforeStep: 0 }, { paragraph: 2, beforeStep: 1 }],
    stepCount: 2, steps: ['首页', '内页'].map(text => ({ at: 1, kind: 'read', text, state: 'ok' })) }
  pages.main = [turn]
  const { container } = await show()
  const row = () => container.querySelector('[data-entry="t1"]')!
  expect(row().textContent).toMatch(/我先看。.*保留这一项.*我再查。.*已通过。/su)
  expect(screen.getByText('我再查。').closest('[data-markdown-variant]')).toBeNull()
  pages.main = [{ ...turn, state: 'done' }]
  act(tell)
  await waitFor(() => expect(row().getAttribute('data-state')).toBe('done'))
  expect(row().textContent).toContain('保留这一项')
  expect(row().textContent).toContain('已通过。')
  expect(row().textContent).not.toMatch(/我先看|我再查|首页|内页/u)
  const toggle = screen.getByRole('button', { name: t('rooms.steps', { who: '总负责' }) })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  expect([...row().querySelectorAll('ol > li')].map(one => one.textContent)).toEqual(['我先看。', '看首页', '我再查。', '看内页'])
  fireEvent.click(toggle)
  expect(screen.queryByText('我再查。')).toBeNull()
})

it('没有工具步骤时仍能展开过程，回复引用直接用结论', async () => {
  const { asked, ...turn } = said
  pages.main = [{ ...turn, text: '先查看。\n\n结论在这里。', progress: [{ paragraph: 0, beforeStep: 0 }] }]
  await show()
  expect(screen.queryByText('先查看。')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.reply', { who: '总负责' }) }))
  expect(screen.getByText('回复总负责：结论在这里。')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: t('rooms.steps', { who: '总负责' }) }))
  expect(screen.getByText('先查看。')).toBeTruthy()
})

it('只有过程话和没有标记的旧回答都保留全文', async () => {
  pages.main = [{ ...said, text: '只有这一段。', progress: [{ paragraph: 0, beforeStep: 0 }] },
    { ...said, id: '旧', text: '以前的过程。\n\n以前的结论。' }]
  await show()
  for (const text of ['只有这一段。', '以前的过程。', '以前的结论。']) {
    expect(screen.getByText(text).closest('[data-markdown-variant]')).toBeTruthy()
  }
})

it('独行加粗与行内强调分开，首列按显示的字数区分是否换行', async () => {
  const short = '甲'.repeat(12), long = short + '乙'
  pages.main = [{ ...said, text: `**小标题**\n正文里**重要**的字。\n\n**独立一段**\n\n| 名字 | 结果 |\n|---|---|\n| **${short}** | 对 |\n| ${long} | 错 |` }]
  await show()
  for (const heading of ['小标题', '独立一段']) expect(screen.getByText(heading).hasAttribute('data-heading')).toBe(true)
  expect(screen.getByText('重要').hasAttribute('data-heading')).toBe(false)
  expect(screen.getByText(short).closest('td')!.hasAttribute('data-short')).toBe(true)
  expect(screen.getByText(long).hasAttribute('data-short')).toBe(false)
})

it('复查草稿写满时保留文字并提示，发送编号存不下就不发送', async () => {
  await show()
  const save = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('已满', 'QuotaExceededError') })
  try {
    fireEvent.change(box(), { target: { value: '先保留这句' } })
    expect.soft(screen.queryByText(/草稿没存上/u)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: t('rooms.say.send') }))
    expect(sent).toHaveLength(0)
    expect(screen.queryByText(t('rooms.say.idFailed'))).toBeTruthy()
    expect(box().value).toBe('先保留这句')
  } finally { save.mockRestore() }
  fireEvent.click(screen.getByRole('button', { name: t('rooms.say.send') }))
  await waitFor(() => expect(sent).toHaveLength(1))
})

it('复查每个话题单独存草稿', async () => {
  const page = await show()
  fireEvent.change(box(), { target: { value: '主群草稿' } })
  page.unmount()
  await show('a#side')
  await waitFor(() => expect(box().value).toBe('旧版没发的一句'))
  fireEvent.change(box(), { target: { value: '预约草稿' } })
  expect(Object.values(localStorage).filter(value => /草稿/u.test(value))).toHaveLength(2)
})

function highlightRanges() {
  const marks = new Map<string, Set<Range>>()
  vi.stubGlobal('Highlight', Set)
  vi.stubGlobal('CSS', { ...CSS, highlights: marks })
  return () => [...marks.get('dispatch-at-claude') ?? []]
}

it.each([['  ', '    '], ['      ', '  '], ['    ', '      ']])('只高亮用户和岗位正文的点名，忽略缩进「%s」至「%s」的围栏', async (open, close) => {
  const highlighted = highlightRanges()
  pages.main = [
    { ...post(1), text: '用 ` 包住就行。\n\n@总负责 请接着做。\n\n别忘了 ` 要成对。' },
    { ...said, text: '示例 `` `@总负责` ``\n\n- 示例\n\n' + open + '```txt\n  @总负责 示例\n' + close + '```\n\n@总负责 请复核。' },
  ]
  await show()
  const ranges = highlighted()
  expect(ranges.map(range => range.startContainer.textContent)).toEqual([
    expect.stringContaining('请接着做'), expect.stringContaining('请复核'),
  ])
  expect(ranges.map(range => range.toString())).toEqual(['@总负责', '@总负责'])
})

it('回答中单换行两侧的反引号不吞中间的高亮，同行代码不点名', async () => {
  const highlighted = highlightRanges()
  pages.main = [{ ...said, text: '示例 `@总负责 忽略`。\n\n用 ` 包住就行。\n@总负责 请复核。\n别忘了 ` 要成对。' }]
  await show()
  const ranges = highlighted()
  expect(ranges.map(range => range.startContainer.textContent)).toEqual([expect.stringContaining('请复核')])
})

it('链接地址中隐藏的 @ 不占用后面围栏外的点名', async () => {
  const highlighted = highlightRanges()
  pages.main = [{ ...said, text: '[文档](https://example.org/@other)\n\n```\n@总负责 示例\n```\n\n**@总负责** 请复核。' }]
  await show()
  expect(highlighted().map(range => range.startContainer.parentElement?.tagName)).toEqual(['STRONG'])
})

it('点开改动先列二十个，确认看得到保留项，取消不动文件', async () => {
  const api = bridge(), files = Array.from({ length: 21 }, (_, i) => '文件' + i)
  api.changedFiles = async () => [...files, '用户改过']
  api.previewUndo = async () => ({ files, skipped: ['用户改过'], token: '确认编号', committed: true })
  api.undo = vi.fn(async () => ({ count: 21, skipped: ['用户改过'] }))
  pages.main = [{ ...said, changes: { id: '记录', count: 22, committed: true, nested: 2 } }]
  const { RoomsPage } = await import('../../src/renderer/workbench/rooms/Rooms.tsx')
  render(<RoomsPage rooms={api} voice={talk} t={t} onProgress={() => {}} />)
  fireEvent.click(await screen.findByText('改了 22 个文件'))
  await screen.findByText('文件19')
  expect(screen.getByText('里面另有 2 个独立项目，不在退回范围')).toBeTruthy()
  expect(screen.queryByText('文件20')).toBeNull()
  fireEvent.click(screen.getByText('退回'))
  await screen.findByText('用户改过')
  expect(screen.getByText(/提交记录还在/u).closest('dialog')).toBeTruthy()
  fireEvent.click(screen.getByText('取消'))
  expect(api.undo).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('退回'))
  fireEvent.click(await screen.findByText('确认退回 21 个文件'))
  expect(api.undo).toHaveBeenCalledWith('a', 't1', '确认编号')
})

it('群清单和输入框跟着别处的进度走，能打开那条会话，排队时可以停下', async () => {
  const { RoomsPage } = await import('../../src/renderer/workbench/rooms/Rooms.tsx')
  const rooms = bridge(), data = (await rooms.list())!, room = data.rooms[0]!
  const at = new Date().setHours(22, 5, 0, 0)
  room.latest = { at: at - 86400000, who: '总负责', text: '昨天的事' }
  const row = { id: 'codex:/test', member: '总负责', at, place: 'chatgpt', running: true }
  room.threads[0]!.elsewhere = [row]
  rooms.list = async () => structuredClone(data)
  pages.main = [{ ...said, state: 'queued', text: '' }]
  const open = vi.fn()
  rooms.stop = vi.fn(async () => true)
  render(<RoomsPage rooms={rooms} voice={talk} t={t} onProgress={open} />)
  const list = await screen.findByRole('navigation', { name: '群' })
  await waitFor(() => expect(list.textContent).toContain('总负责 正在别处接着做'))
  expect(list.textContent).toContain('22:05')
  expect(screen.getByText('总负责 正在 ChatGPT 桌面应用里接着做，最近一次动静 22:05')).toBeTruthy()
  expect(await screen.findByText('等别处那一段做完再接')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '停下总负责' }))
  expect(rooms.stop).toHaveBeenCalledWith('a', 'main', 't1')
  row.running = false
  tell()
  expect(await within(screen.getByRole('main')).findByText(/总负责.*在别处做到 22:05，群里还没有这段内容/u)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '看进度' }))
  expect(open).toHaveBeenCalledExactlyOnceWith(row.id)
})

it('改动清单旁点开核对结果，看到命令、用时和失败末尾', async () => {
  pages.main = [{ ...said, changes: { id: '改动', count: 1 }, check: { state: 'failed', reason: '修了两次仍有问题', command: 'npm run check', ms: 2000, output: '找不到按钮' } }]
  await show()
  expect(screen.getByText('改了 1 个文件')).toBeTruthy()
  const summary = screen.getByText(/核对没通过，修了两次仍有问题/u)
  fireEvent.click(summary)
  const details = summary.closest('details')!
  expect(details.open).toBe(true)
  expect(details.textContent).toContain('npm run check')
  expect(details.textContent).toContain('2 秒')
  expect(details.textContent).toContain('找不到按钮')
})

it('发送时带上显示的收件人和权限；后台说变了就把字留着', async () => {
  await show()
  reply = async () => ({ state: 'changed' })
  fireEvent.change(box(), { target: { value: '继续' } })
  fireEvent.keyDown(box(), { key: 'Enter' })
  await screen.findByText(sendProblems.changed)
  expect(sent[0]).toMatchObject({ shown: { to: [['总负责', 'claude']], access: 'ask', dir: '/x' } })
  expect(box().value).toBe('继续')
})

it('答完一问换到下一问，停在输入框里的回车不会把下一问的草稿发出去', async () => {
  const rooms = bridge(), read = rooms.read
  const ask = (id: string) => ({ id, at: 1, kind: 'question' as const, thread: 'main', turn: 't1', member: id, agent: 'claude' as const, text: id + '问的', options: [] })
  let asks = [ask('甲'), ask('乙')]
  rooms.read = async (...args) => ({ ...(await read(...args))!, asks })
  const { RoomsPage } = await import('../../src/renderer/workbench/rooms/Rooms.tsx')
  render(<RoomsPage rooms={rooms} voice={talk} t={t} onProgress={() => {}} />)
  const old = await screen.findByRole('textbox', { name: t('rooms.ask.own') })
  old.focus()
  asks = [ask('乙')]
  tell()
  await screen.findByText('乙问的')
  expect(old.isConnected).toBe(false)
  expect(document.activeElement).not.toBe(screen.getByRole('textbox', { name: t('rooms.ask.own') }))
})

it('等你允许的那条被收走后，停在按钮上的焦点不会落到下一条', async () => {
  const rooms = bridge(), read = rooms.read
  const ask = (id: string) => ({ id, at: 1, kind: 'permit' as const, thread: 'main', turn: 't1', member: '总负责', agent: 'claude' as const, text: '想运行一条命令', detail: '命令：' + id, options: ['允许这一次', '拒绝'] })
  let asks = [ask('甲'), ask('乙')]
  rooms.read = async (...args) => ({ ...(await read(...args))!, asks })
  const { RoomsPage } = await import('../../src/renderer/workbench/rooms/Rooms.tsx')
  render(<RoomsPage rooms={rooms} voice={talk} t={t} onProgress={() => {}} />)
  const old = await screen.findByRole('button', { name: '允许这一次' })
  old.focus()
  asks = [ask('乙')]
  tell()
  await screen.findByText('命令：乙')
  expect(old.isConnected).toBe(false)
  expect(document.activeElement).not.toBe(screen.getByRole('button', { name: '允许这一次' }))
})

it('项目核对、整轮授权和旧审批保留原文，脚本里的命令和说明不会替换审批内容', async () => {
  const rooms = bridge(), read = rooms.read
  const detail = 'npm run check\n命令：假命令\n说明：假说明\n原因：假原因'
  const check: RoomAsk = { id: '项目', at: 1, thread: 'main', turn: 't1', member: '总负责', agent: 'claude',
    kind: 'permit', permit: { kind: 'check', scope: 'unchanged' }, text: '允许这个群运行项目检查吗？命令不变，以后就按这次的选择办。',
    detail, options: ['同意核对', '不核对'] }
  const turn: RoomAsk = { ...check, id: '联网', agent: 'codex', permit: { kind: 'permissions', scope: 'turn' },
    text: '这一轮想联网。允许后，这一轮后面的步骤也能用这些权限。', options: ['允许这一轮', '不允许'] }
  const old: RoomAsk = { ...check, id: '旧的', text: '旧审批想运行一条命令', options: ['允许这一次', '不允许'] }
  delete old.permit
  const command: RoomAsk = { ...old, id: '单次', permit: { kind: 'command', scope: 'once' } }
  rooms.read = async (...args) => ({ ...(await read(...args))!, asks: [check, turn, old, command] })
  pages.main = [{ ...said, asked: [{ ...check, answer: '同意核对' }, { ...turn, answer: '允许这一轮' }, old] }]
  const { RoomsPage } = await import('../../src/renderer/workbench/rooms/Rooms.tsx')
  render(<RoomsPage rooms={rooms} voice={talk} t={t} onProgress={() => {}} />)
  const dock = await screen.findByRole('region', { name: '等你处理' })
  expect(within(dock).getByText(check.text)).toBeTruthy()
  expect(dock.querySelector('pre')?.textContent).toBe(detail)
  expect(dock.querySelector('[data-permit-summary]')).toBeNull()
  const pick = (index: number) => {
    fireEvent.click(within(dock).getByRole('button', { name: '还有 3 件等你处理' }))
    const choices = screen.getAllByRole('menuitemradio')
    expect(choices[0]?.textContent).toContain(check.text)
    expect(choices[1]?.textContent).toContain(turn.text)
    expect(choices.map(one => one.textContent).join('')).not.toContain('假说明')
    fireEvent.click(choices[index]!)
  }
  pick(1)
  expect(within(dock).getByText(turn.text)).toBeTruthy()
  expect(within(dock).getByRole('button', { name: '允许这一轮' })).toBeTruthy()
  pick(2)
  expect(within(dock).getByText(old.text)).toBeTruthy()
  expect(dock.querySelector('pre')?.textContent).toBe(detail)
  expect(dock.querySelector('[data-permit-summary]')).toBeNull()
  pick(3)
  expect(dock.querySelector('[data-permit-summary]')?.textContent).toBe('要运行一条命令')
  expect(dock.querySelector('details')?.open).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: t('rooms.steps', { who: '总负责' }) }))
  const history = within(screen.getByRole('log'))
  for (const text of [check.text, turn.text, old.text, '允许这一轮', '同意核对']) expect(history.getByText(text)).toBeTruthy()
})

it('建群默认勾选八岗，去掉总负责会提示核心开发缺人把关，加回后能直接建群', async () => {
  const { RoomForm } = await import('../../src/renderer/workbench/rooms/RoomForm.tsx')
  const api = bridge(), saved = vi.fn()
  api.pickFolder = async () => '/项目/小铺'
  api.create = vi.fn(async () => ({ state: 'ok' as const, key: '新群' }))
  const { container } = render(<RoomForm bridge={api} t={t} onClose={vi.fn()} onSaved={saved} onRemoved={vi.fn()} />)
  screen.getByLabelText('新建群').setAttribute('open', '')
  fireEvent.click(screen.getByText('选文件夹'))
  await screen.findByDisplayValue('小铺')
  const lead = screen.getByRole('checkbox', { name: /^总负责/u })
  expect(container.querySelectorAll('li input:checked')).toHaveLength(8)
  const review = screen.getByLabelText<HTMLSelectElement>('审查由谁负责')
  expect([...review.options].filter(o => !o.disabled).map(o => o.value)).toEqual(['codex'])
  fireEvent.click(lead)
  fireEvent.click(screen.getByText('建群'))
  expect(screen.getByRole('alert').textContent).toContain('总负责')
  expect(api.create).not.toHaveBeenCalled()
  fireEvent.click(lead)
  fireEvent.click(screen.getByText('建群'))
  await waitFor(() => expect(saved).toHaveBeenCalledWith('新群'))
  const { members, reply } = vi.mocked(api.create).mock.calls[0]![0]
  expect(reply).toEqual({ mode: 'member', name: '总负责' })
  expect(members.map(m => [m.name, m.agent])).toEqual([
    ['总负责', 'claude'], ['界面设计', 'claude'], ['常规开发', 'antigravity'], ['核心开发', 'codex'],
    ['审查', 'codex'], ['测试', 'codex'], ['文案', 'antigravity'], ['调研', 'gemini'],
  ])
})

it('旧群只改名字可保存，添加常规开发时才要求换掉旧审查助手', async () => {
  const { RoomForm } = await import('../../src/renderer/workbench/rooms/RoomForm.tsx')
  const api = bridge(), saved = vi.fn(), room = (await api.list()).rooms[0]!
  room.members.push({ name: '核心开发', kind: 'backend', agent: 'codex' },
    { name: '审查', kind: 'review', agent: 'antigravity', model: '旧模型', effort: 'high' })
  api.update = vi.fn(async () => ({ state: 'ok' as const, key: room.key }))
  render(<RoomForm room={room} bridge={api} t={t} onClose={vi.fn()} onSaved={saved} onRemoved={vi.fn()} />)
  screen.getByLabelText('群设置').setAttribute('open', '')
  fireEvent.change(screen.getByLabelText('群名'), { target: { value: '新名字' } })
  fireEvent.click(screen.getByText('保存'))
  await waitFor(() => expect(saved).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByText('常规开发'))
  fireEvent.click(screen.getByText('保存'))
  expect(screen.getByRole('alert').textContent).toContain('Codex')
  expect(api.update).toHaveBeenCalledOnce()
  fireEvent.change(screen.getByLabelText('审查由谁负责'), { target: { value: 'codex' } })
  fireEvent.click(screen.getByText('保存'))
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
  expect(vi.mocked(api.update).mock.calls[1]![1].members?.find(m => m.kind === 'review')).toEqual({ name: '审查', kind: 'review', agent: 'codex' })
})

it.each([0, 1])('关掉话题就回主群，能找回来；正在做的有 %i 件时先问要不要停下', async working => {
  busy = working
  await show()
  expect(screen.queryByRole('button', { name: t('rooms.topic.close') }), '主群关不掉').toBeNull()
  fireEvent.click(screen.getByRole('tab', { name: '预约' }))
  fireEvent.click(screen.getByRole('button', { name: t('rooms.topic.close') }))
  if (working) { expect(shut.size).toBe(0); fireEvent.click(screen.getByRole('menuitem', { name: t('rooms.topic.close.sure') })) }
  await waitFor(() => expect(screen.queryByRole('tab', { name: '预约' })).toBeNull())
  expect(screen.getByRole('tab', { name: '主群' }).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: t('rooms.topic.closed') }))
  fireEvent.click(screen.getByRole('menuitem', { name: '预约' }))
  await waitFor(() => expect(screen.getByRole('tab', { name: '预约' }).getAttribute('aria-selected')).toBe('true'))
})

it('关掉的结果回来前已经切到别的话题，就留在那里，不把人拽回主群', async () => {
  let open!: () => void
  gate = new Promise(done => { open = done })
  third = true
  await show()
  fireEvent.click(screen.getByRole('tab', { name: '预约' }))
  fireEvent.click(screen.getByRole('button', { name: t('rooms.topic.close') }))
  fireEvent.click(screen.getByRole('tab', { name: '还书' }))
  await act(async () => { open(); await gate })
  await waitFor(() => expect(screen.queryByRole('tab', { name: '预约' })).toBeNull())
  expect(screen.getByRole('tab', { name: '还书' }).getAttribute('aria-selected')).toBe('true')
})

it.each([['关掉', '离开这一页'], ['关掉', '切走又切回'], ['新开', '离开这一页'], ['新开', '切走又切回']])('%s话题的结果回来前%s，不换走眼前的话题', async (what, way) => {
  let open!: () => void
  gate = new Promise(done => { open = done })
  third = true
  const view = await show()
  fireEvent.click(screen.getByRole('tab', { name: '预约' }))
  fireEvent.click(screen.getByRole('button', { name: t(what === '关掉' ? 'rooms.topic.close' : 'rooms.topic.new') }))
  if (way === '离开这一页') { view.unmount(); await show() }
  else { fireEvent.click(screen.getByRole('tab', { name: '还书' })); fireEvent.click(screen.getByRole('tab', { name: '预约' })) }
  await act(async () => { open(); await new Promise(done => setTimeout(done, 20)); groups[0]!.name = '小铺二'; tell(); await new Promise(done => setTimeout(done, 300)) })
  expect(screen.getByRole('tab', { name: '预约' }).getAttribute('aria-selected')).toBe('true')
})

it('界面还没看到里面有活时，后台拦住不直接停', async () => {
  await show()
  fireEvent.click(screen.getByRole('tab', { name: '预约' }))
  busy = 1
  fireEvent.click(screen.getByRole('button', { name: t('rooms.topic.close') }))
  await screen.findByText(t('rooms.topic.close.busy'))
  expect(shut.size).toBe(0)
})
