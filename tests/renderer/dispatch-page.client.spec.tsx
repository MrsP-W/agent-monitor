// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { openCase, resetCommitteeMemory } from '../../src/renderer/workbench/DispatchCommittee.tsx'
import { DispatchPage } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { CommitteeBridge, CommitteeCase, CommitteeSnapshot } from '../../src/shared/committee.ts'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const at = Date.now()
const base = { at, questions: [], answers: [], seats: [], merger: 'claude' as const, replies: {}, files: [], views: {}, picks: {} }
const made = { at, name: '资料册', dir: '/项目/资料册' }
const proposal = { version: 1, title: '记账本', verdict: 'do', reason: '便于查找。', days: { smooth: 3, steady: 5 }, cost: 0, goal: '可检索', done: [], deliver: [], disputes: [], skip: [], risk: '延期', risks: [],
  bots: [{ kind: 'lead', name: '总负责', duty: '组织验收', agent: 'claude', model: 'opus', effort: 'high', write: true }], milestones: [{ id: '一', title: '样稿', day: 1, see: '页面', pass: ['能打开'] }], spares: [], changes: [], absent: [], opinions: [] } as NonNullable<CommitteeCase['proposal']>
const cases: CommitteeCase[] = [
  { ...base, id: '搁', idea: '搁着的想法', stage: 'shelved', proposal: { ...proposal, title: '花园日历' } },
  { ...base, id: '成', idea: '整理资料', stage: 'started', proposal, approved: made, build: { done: 3 } },
  { ...base, id: '评', idea: '旧书交换', stage: 'meeting' },
  { ...base, id: '问', idea: '小区拼车', stage: 'asking', questions: [{ id: '一', text: '给谁用？', options: ['自己', '团队'] }] },
]
const snapshotOf = (more: Partial<CommitteeSnapshot> = {}): CommitteeSnapshot => ({ home: '/项目', cases, waiting: ['问'], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] }, ...more })
const voice = { onHearing: () => () => {} } as unknown as DispatchBridge
const page = (more: Partial<CommitteeSnapshot> = {}, bridge: object = {}) => <DispatchPage bridge={bridge as CommitteeBridge} voice={voice} snapshot={snapshotOf(more)} t={t} />
const title = () => document.querySelector('[data-committee] h2')!.textContent
const button = (name: string) => screen.queryByRole('button', { name })
const click = (name: string) => fireEvent.click(button(name)!)
const frame = () => document.querySelector<HTMLElement>('[data-cases] > div')!.dataset

let wide = 1300, tell = () => {}
beforeEach(() => {
  wide = 1300; localStorage.clear()
  vi.stubGlobal('ResizeObserver', class { constructor(private readonly hook: (list: unknown[]) => void) {} observe(node: Element) { if ('cases' in (node as HTMLElement).dataset) { tell = () => this.hook([{ contentRect: { width: wide } }]); tell() } } unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = () => {}
})
afterEach(() => { cleanup(); resetCommitteeMemory(); vi.unstubAllGlobals() })

it('清单分四段：等你处理、进行中、已立项、已搁置；每行是名字和现在的状态', () => {
  render(page())
  const list = screen.getByRole('navigation', { name: t('dispatch.list') })
  expect(within(list).getAllByRole('heading', { level: 3 }).map(one => one.textContent)).toEqual((['waiting', 'running', 'done', 'shelved'] as const).map(kind => t(`dispatch.list.${kind}`)))
  expect(within(list).getAllByRole('listitem').map(row => [row.querySelector('b')!.textContent, row.querySelector('small')!.textContent])).toEqual([
    ['小区拼车', t('dispatch.committee.ask.title', { n: 1 })], ['旧书交换', t('dispatch.committee.rowMeeting', { n: 0 })], ['资料册', t('dispatch.committee.rowStarted')], ['花园日历', t('dispatch.committee.rowShelved')]])
})

it('没选过就看第一份，之后清单换了顺序也不跟着变；点哪一行看哪一份，点「新立项」写新想法', () => {
  const view = render(page())
  expect(title()).toBe('小区拼车')
  view.rerender(page({ waiting: ['评'] }))
  expect(title()).toBe('小区拼车')
  // 从追问那一页直接去新立项：上一页的题不留在页面上。
  click(t('dispatch.list.new'))
  expect([title(), screen.queryAllByRole('radio').length, button(t('dispatch.committee.drop'))]).toEqual([t('dispatch.list.new'), 0, null])
  fireEvent.click(screen.getByText('资料册'))
  expect(title()).toBe('资料册')
  expect(document.querySelector('nav [aria-current]')!.textContent).toContain('资料册')
  click(t('dispatch.list.new'))
  expect([title(), screen.queryByRole('textbox', { name: t('dispatch.committee.idea') }) !== null, button(t('dispatch.list.new'))!.getAttribute('aria-current')]).toEqual([t('dispatch.list.new'), true, 'true'])
})

it('一份立项也没有时，整页就是写想法，没有清单；交上去以后直接打开那一份', async () => {
  const begin = vi.fn(async () => '新')
  const view = render(page({ cases: [], waiting: [] }, { begin }))
  expect([screen.queryByRole('navigation'), button(t('dispatch.list.show'))]).toEqual([null, null])
  fireEvent.change(screen.getByRole('textbox', { name: t('dispatch.committee.idea') }), { target: { value: '做个日历' } })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: new RegExp(t('dispatch.committee.begin'), 'u') })) })
  view.rerender(page({ cases: [...cases, { ...base, id: '新', idea: '做个日历', stage: 'preparing' }] }))
  expect(title()).toBe('做个日历')
})

it('取消了的那一份没了，就看清单上的第一份', async () => {
  const drop = vi.fn(async () => true)
  openCase('评')
  const view = render(page({}, { drop }))
  click(t('dispatch.committee.drop'))
  await act(async () => { click(t('dispatch.committee.drop')) })
  expect(drop).toHaveBeenLastCalledWith('评', false)
  view.rerender(page({ cases: cases.filter(item => item.id !== '评') }))
  expect(title()).toBe('小区拼车')
})

it('清单收起来还能打开，写明另有几项等你处理；重开还是收着的；窄了变成抽屉，选好就收起', () => {
  openCase('成')
  let view = render(page())
  click(t('dispatch.list.hide'))
  expect(frame().noList).toBe('')
  view.unmount()
  view = render(page())
  expect(frame().noList).toBe('')
  const show = t('dispatch.list.showWaiting', { n: 1 })
  expect(button(show)!.querySelector('em')!.textContent).toBe('1')
  click(show)
  expect(frame().noList).toBeUndefined()
  act(() => { wide = 520; tell() })
  click(show)
  expect(frame().drawer).toBe('')
  fireEvent.click(screen.getByText('旧书交换'))
  expect([frame().drawer, title()]).toEqual([undefined, '旧书交换'])
  click(show); fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  fireEvent.keyDown(document.querySelector('nav')!, { key: 'Escape' })
  expect(frame().drawer).toBeUndefined()
})

it('有立项记录读不出来：清单里写明几份、去哪找回；没有就不写', () => {
  render(page({ cases: [], waiting: [], lost: 2 }))
  expect(screen.getByRole('note').textContent).toMatch(/^有 2 份立项记录读不出来.*「记录备份」/u)
  cleanup()
  render(page())
  expect(screen.queryByRole('note')).toBeNull()
})

const shell = async (committee: object, more: object = {}, sessions: object[] = []) => {
  let focus = (_key: string) => {}
  const dispatch = { ...voice, roles: async () => null, committee: { onChange: () => () => {}, ...committee }, onFocus: (hook: typeof focus) => { focus = hook; return () => {} }, ...more } as unknown as DispatchBridge
  await act(async () => { render(<WorkbenchShell t={t} useActivity={pick => pick({} as never)} useMonitor={pick => pick({ sessions, running: 0 } as never)} dispatch={dispatch}
    sessionOf={() => undefined} SessionProvider={({ children }: { children?: ReactNode }) => <>{children}</>} renderSlot={() => null} />) })
  return (key: string) => act(async () => focus(key))
}

it('导航上的标记跟着等你处理的立项；点系统提醒直接打开那一份', async () => {
  const focus = await shell({ read: async () => snapshotOf() })
  expect(button(t('dispatch.navWaiting'))).not.toBeNull()
  await focus('committee:成')
  expect(title()).toBe('资料册')
  await focus('committee:评')
  expect(title()).toBe('旧书交换')
  cleanup()
  await shell({ read: async () => snapshotOf({ waiting: [] }) })
  expect([button(t('dispatch.navWaiting')), button(t('dispatch.title')) !== null]).toEqual([null, true])
})

it('总览的「等你处理」列出停下来等他的项目，点开就是那一份；还没进名单的不列', async () => {
  const progress = { stages: [{ n: 1, title: '样稿', state: '等验收' as const }], waits: [], left: [] }
  const project = { ...cases[1]!, approved: { ...made, handoff: { openedAt: at, session: 'claude:会话' } }, progress }
  const group = () => { const side = document.querySelector<HTMLElement>('[data-monitor-region="progress"]'); return side && within(side).queryByRole('region', { name: t('monitor.attention') }) }
  await shell({ read: async () => snapshotOf({ cases: [project, cases[3]!], waiting: ['成', '问'] }) })
  const rows = within(group()!).getAllByRole('button')
  expect(rows.map(row => row.textContent)).toEqual(['资料册第 1 阶段做完了，等你验收'])
  await act(async () => { fireEvent.click(rows[0]!) })
  expect(title()).toBe('资料册')
  cleanup()
  // 几个都在等的，顺序和立项清单、菜单栏一样。
  const later = { ...project, id: '后', approved: { ...project.approved, name: '记账本' } }
  await shell({ read: async () => snapshotOf({ cases: [project, later], waiting: ['后', '成'] }) })
  expect(within(group()!).getAllByRole('button').map(row => row.querySelector('b')!.textContent)).toEqual(['记账本', '资料册'])
  cleanup()
  await shell({ read: async () => snapshotOf({ cases: [project], waiting: [] }) })
  expect(group()).toBeNull()
  cleanup()
  // 项目的那个会话自己在问他：只算一件。问的是别的会话，或者没认出项目的会话，就各算各的。
  const asking = (id: string) => ({ id, agent: 'claude', surface: 'desktop', title: '会话' + id, cwd: '/项目/资料册', startedAt: at - 60_000, lastRecordedAt: at, status: 'waiting', prompt: '', steps: [], files: [],
    attentions: [{ id: 'approval:1:2:0:question:byte:9:0', kind: 'approval', at, native: { kind: 'question', questions: [{ question: '可以验收吗？', options: [] }] } }] })
  const halted = { ...asking('claude:会话'), status: 'error', attentions: [{ id: 'failure:/a.jsonl:error:byte:120:0', kind: 'error', at, timeRecorded: true, label: '额度不足', stopped: { reason: 'quota' } }] }
  const unknown = { ...project, approved: { ...project.approved, handoff: { openedAt: at } } }
  for (const [item, session, rows, total] of [[project, asking('claude:会话'), 1, 1], [project, asking('claude:别的'), 2, 2], [unknown, asking('claude:会话'), 2, 2], [project, halted, 2, 2]] as const) {
    await shell({ read: async () => snapshotOf({ cases: [item], waiting: ['成'] }) }, {}, [session])
    expect(within(group()!).getAllByRole('listitem')).toHaveLength(rows)
    expect(document.body.textContent).toContain('等你处理 · ' + total)
    // 只看 Claude 时照样列，只看别家时不列。
    const pick = (agent: string) => fireEvent.click(within(screen.getByRole('group', { name: t('monitor.filter') })).getByRole('button', { name: new RegExp('^' + agent, 'u') }))
    pick('Claude')
    expect(within(group()!).getAllByRole('listitem')).toHaveLength(rows)
    pick('Codex')
    expect(group()).toBeNull()
    cleanup(); localStorage.clear()
  }
})

it('不能立项时导航里没有「调度」', async () => {
  await shell({ read: async () => null })
  expect([button(t('dispatch.title')), button(t('dispatch.navWaiting'))]).toEqual([null, null])
})

it('设置里的默认分工：没有派活脚本时整段不出现；没读到时能再试', async () => {
  const roles = vi.fn(async (): Promise<null> => { throw new Error('没读到') })
  await shell({ read: async () => null }, { roles })
  await act(async () => { click(t('rail.settings')) })
  const group = () => screen.queryByRole('region', { name: t('monitor.defaultRoles') })
  expect(group()!.textContent).toContain(t('monitor.defaultRoles.unread'))
  roles.mockImplementation(async () => null)
  await act(async () => { fireEvent.click(within(group()!).getByRole('button', { name: t('model.retry') })) })
  expect(group()).toBeNull()
})

it('界面文字里不再提群聊：只有备份说明写明以前的群聊记录也在', () => {
  const rooms = Object.entries(zh).filter(([key]) => !key.startsWith('rooms.'))
  expect(rooms.filter(([, text]) => /群|话题/u.test(text)).map(([key]) => key)).toEqual(['project.backup.help'])
})
