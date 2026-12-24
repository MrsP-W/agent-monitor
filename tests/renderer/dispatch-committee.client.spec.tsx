// @vitest-environment jsdom
import { act as settling, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CommitteeRow, DispatchCommittee, openCase } from '../../src/renderer/workbench/DispatchCommittee.tsx'
import { resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { CommitteeBridge, CommitteeCase, CommitteeSnapshot } from '../../src/shared/committee.ts'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'
import { notesDisk, quits } from './notes-disk.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
afterEach(() => { cleanup(); resetDispatchMemory() })
const at = Date.now()
const fireAndSettle = (node: HTMLElement) => settling(async () => { fireEvent.click(node) })
const base = { id: '甲', at, idea: '整理资料', questions: [], answers: [], seats: [], merger: 'claude' as const, picks: {} }
const ready: CommitteeCase = { ...base, stage: 'ready', proposal: {
  version: 1, title: '资料整理', verdict: 'do', reason: '便于查找。', days: { smooth: 3, steady: 5 }, cost: 0, goal: '可检索', done: [{ text: '能找到资料' }], deliver: ['说明书'], disputes: [], skip: [], risk: '延期', risks: [],
  bots: [{ kind: 'lead', name: '总负责', duty: '组织验收', agent: 'claude', model: 'opus', effort: 'default', write: true }],
  milestones: [{ id: '一', title: '查看样稿', day: 1, see: '页面', pass: ['页面显示示例资料'] }, { id: '二', title: '交付', day: 3, see: '成品', pass: ['能看到已保存的资料'] }], spares: [], changes: [], absent: [], opinions: [] } }
const show = (snapshot: Partial<CommitteeSnapshot>) => render(<DispatchCommittee bridge={{} as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
  snapshot={{ home: '/项目', cases: [], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] }, ...snapshot }} t={t} now={at} hasGroup={() => false} onBack={vi.fn()} onOpenGroup={vi.fn()} />)

it('额度用完的委员不写「可参加」，读不到恢复时间就照实说未知', () => {
  show({ members: [{ agent: 'claude', model: 'fable' }, { agent: 'codex', model: 'gpt', out: true }, { agent: 'antigravity', model: 'gemini', out: true, backAt: at + 60_000 }] })
  expect(screen.getAllByText(t('dispatch.committee.canJoin'))).toHaveLength(1)
  expect(screen.getByText(t('dispatch.committee.outUnknown'))).toBeTruthy()
  expect(screen.getByText(/额度用完，.*\d+:\d+ 恢复/u)).toBeTruthy()
})

it('有立项记录读不出来：首页写明几份、去哪找回；没有就不写', () => {
  const page = show({ lost: 2 })
  expect(screen.getByRole('note').textContent).toMatch(/^有 2 份立项记录读不出来.*「记录备份」/u)
  page.unmount()
  show({})
  expect(screen.queryByRole('note')).toBeNull()
})

it('刚换过人的岗位标成刚改的，批准以后不再标', () => {
  const lead = ready.proposal!.bots[0]!, item = { ...ready, proposal: { ...ready.proposal!, version: 2, bots: [lead, { ...lead, kind: 'review' as const, name: '审查', agent: 'codex' as const, changed: true as const }] } }
  openCase('甲')
  const page = show({ cases: [item] })
  const row = () => screen.getByRole('heading', { name: /审查/u })
  expect(row().textContent).toContain(t('dispatch.committee.changed'))
  expect(screen.getByRole('heading', { name: /总负责/u }).textContent).not.toContain(t('dispatch.committee.changed'))
  page.unmount(); openCase('甲')
  show({ cases: [{ ...item, stage: 'started', approved: { at, name: '资料册', dir: '/项目/资料册', key: 'dir:/项目/资料册', step: 0 }, build: { done: 5 } }] })
  expect(row().textContent).not.toContain(t('dispatch.committee.changed'))
})

it.each(['agents', 'tools'] as const)('现在不能评估时写明原因、停用提交，历史立项仍能点开看（%s）', blocked => {
  const why = t(`dispatch.committee.blocked.${blocked}`)
  show({ blocked, cases: [ready] })
  fireEvent.change(screen.getByRole('textbox', { name: t('dispatch.committee.idea') }), { target: { value: '新想法' } })
  expect((screen.getByRole('button', { name: t('dispatch.committee.begin') }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText(why)).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /资料整理/u }))
  expect(screen.getByText('便于查找。')).toBeTruthy()
  expect(screen.getByText(why)).toBeTruthy()
  for (const key of ['dispatch.committee.approve', 'dispatch.committee.revise'] as const) expect((screen.getByRole('button', { name: t(key) }) as HTMLButtonElement).disabled, key).toBe(true)
})

it.each([
  ['asking', { questions: [{ id: '问', text: '给谁用？', options: ['自己', '团队'] }] }, 'dispatch.committee.ask.go'],
  ['preparing', { paused: true }, 'dispatch.committee.ask.carryOn'], ['meeting', { paused: true }, 'dispatch.committee.meet.carryOn'],
  ['short', { missing: ['antigravity'] }, 'dispatch.committee.quota.without'],
  ['building', { approved: { at, name: '资料册', dir: '/项目/资料册', step: 0 }, build: { done: 1, broken: 'quit' } }, 'dispatch.committee.build.resume'],
] as const)('停在半路的立项也写明为什么现在接不下去（%s）', (stage, more, key) => {
  openCase('甲')
  show({ blocked: 'tools', cases: [{ ...base, stage, ...more } as unknown as CommitteeCase] })
  expect((screen.getByRole('button', { name: t(key) }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText(t('dispatch.committee.blocked.tools'))).toBeTruthy()
})

it('左栏数几件等他动手，照后台给的那份名单；助手正在改的不算，也不写「等待审阅」', () => {
  const paused: CommitteeCase = { ...base, id: '乙', stage: 'meeting', paused: true }, revising: CommitteeCase = { ...ready, id: '丙', revising: true }
  const row = (cases: CommitteeCase[], waiting: string[]) => render(<CommitteeRow snapshot={{ home: '/项目', cases, waiting, members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} current={false} t={t} onClick={() => {}} />)
  let page = row([revising, paused, ready], ['乙', '甲'])
  expect(screen.getByRole('img', { name: t('dispatch.committee.waitingCount', { n: 2 }) }).textContent).toBe('2')
  expect(page.container.textContent).toContain(t('dispatch.committee.rowPaused'))
  page.unmount()
  page = row([revising], [])
  expect(screen.queryByRole('img')).toBeNull()
  expect(page.container.textContent).toContain(t('dispatch.committee.revising'))
  expect(page.container.textContent).not.toContain(t('dispatch.committee.rowReady'))
  page.unmount()
  show({ cases: [revising], waiting: [] })
  const tag = screen.getByText(t('dispatch.committee.stage.revising'))
  expect(tag.getAttribute('data-s')).toBe('live')
})

it('提出修改写到一半，输入法选词按 Esc 只取消候选，输入框不收起', () => {
  openCase('甲')
  show({ cases: [ready] })
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') }))
  const input = () => screen.queryByRole('textbox', { name: t('dispatch.committee.revise.label') }) as HTMLInputElement | null
  fireEvent.change(input()!, { target: { value: '工期' } })
  fireEvent.keyDown(input()!, { key: 'Escape', isComposing: true })
  expect(input()?.value).toBe('工期')
  fireEvent.keyDown(input()!, { key: 'Escape' })
  expect(input()).toBeNull()
})

const asking = (id: string): CommitteeCase => ({ ...base, id, stage: 'asking', questions: [{ id: '问', text: '给谁用？', options: ['自己', '团队'] }, { id: '钱', text: '花多少？', options: ['不花', '一百'] }] })
const choice = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement
const other = (question: string) => screen.getByRole('textbox', { name: t('dispatch.committee.ask.otherLabel', { question }) }) as HTMLInputElement
const reviseBox = () => screen.queryByRole('textbox', { name: t('dispatch.committee.revise.label') }) as HTMLInputElement | null
const calls = { meet: vi.fn(async () => true), revise: vi.fn(async () => true), drop: vi.fn(async () => true) }
const showing = (cases: CommitteeCase[]) => render(<DispatchCommittee bridge={calls as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
  snapshot={{ home: '/项目', cases, waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} t={t} now={at} hasGroup={() => false} onBack={vi.fn()} onOpenGroup={vi.fn()} />)

it('追问选好、手写的回答：换页再回来都还在，两次立项各记各的；交上去以后才清掉', async () => {
  const cases = [asking('甲'), asking('乙')]
  openCase('甲')
  let page = showing(cases)
  fireEvent.click(choice('团队')); fireEvent.change(other('花多少？'), { target: { value: '两百以内' } })
  page.unmount(); openCase('乙'); page = showing(cases)
  expect([choice('团队').checked, other('花多少？').value]).toEqual([false, ''])
  page.unmount(); openCase('甲'); page = showing(cases)
  expect([choice('团队').checked, other('花多少？').value]).toEqual([true, '两百以内'])
  calls.meet.mockResolvedValueOnce(false)
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.ask.go') }))
  await waitFor(() => expect(calls.meet).toHaveBeenLastCalledWith('甲', { 问: '团队', 钱: '两百以内' }))
  // 没交成：都留着。
  page.unmount(); openCase('甲'); page = showing(cases)
  expect(choice('团队').checked).toBe(true)
  await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.ask.go') }))
  page.unmount(); openCase('甲'); showing(cases)
  expect([choice('团队').checked, other('花多少？').value]).toEqual([false, ''])
})

it('提出修改写到一半换页：回来还开着、字还在；收起再开也在；交上去以后清掉，别的立项看不到', async () => {
  const cases = [ready, { ...ready, id: '乙' }]
  openCase('甲')
  let page = showing(cases)
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') }))
  fireEvent.change(reviseBox()!, { target: { value: '工期压到三天' } })
  page.unmount(); openCase('乙'); page = showing(cases)
  expect(reviseBox()).toBeNull()
  page.unmount(); openCase('甲'); page = showing(cases)
  expect(reviseBox()?.value).toBe('工期压到三天')
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise.no') }))
  page.unmount(); openCase('甲'); page = showing(cases)
  expect(reviseBox()).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') }))
  expect(reviseBox()?.value).toBe('工期压到三天')
  await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.revise.go') }))
  expect(calls.revise).toHaveBeenLastCalledWith('甲', '工期压到三天')
  page.unmount(); openCase('甲'); showing(cases)
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') }))
  expect(reviseBox()?.value).toBe('')
})

/** 重新打开监控台：记在页面里的全没了，只剩存着的那些。 */
const opening = async (disk: ReturnType<typeof notesDisk>, cases: CommitteeCase[], to?: string, bridge: object = calls) => {
  cleanup(); resetDispatchMemory()
  if (to !== undefined) openCase(to)
  await settling(async () => { render(<DispatchCommittee bridge={bridge as CommitteeBridge} voice={{ onHearing: () => () => {}, project: disk.project } as unknown as DispatchBridge}
    snapshot={{ home: '/项目', cases, waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} t={t} now={at} hasGroup={() => false} onBack={vi.fn()} onOpenGroup={vi.fn()} />) })
}
const ideaBox = () => screen.getByRole('textbox', { name: t('dispatch.committee.idea') }) as HTMLTextAreaElement
const type = (box: HTMLElement, value: string) => settling(async () => { fireEvent.change(box, { target: { value } }) })
const wait = (ms: number) => settling(async () => { await vi.advanceTimersByTimeAsync(ms) })

describe('没写完的，重开后还在', () => {
  beforeEach(() => { vi.useFakeTimers(); for (const call of Object.values(calls)) call.mockClear() })
  afterEach(() => { vi.useRealTimers() })

  it.each(quits)('立项的想法：%s后重开字还在，附件写明要重新放，放回去就不再说；不抢焦点，不自己开始', async (_, quit) => {
    const bridge = { begin: vi.fn(async () => '甲'), attach: vi.fn(async (file: File) => ({ id: `f-${file.name}`, name: file.name, kind: 'file', size: 1 })), discard: vi.fn(async () => true) }, disk = notesDisk()
    await opening(disk, [], undefined, bridge)
    const put = (name: string) => settling(async () => { fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(['a'], name)] } }) })
    await type(ideaBox(), '做个记账本'); await put('样子.png')
    await settling(async () => { await quit() })
    const next = disk.reopened()
    await opening(next, [], undefined, bridge)
    expect(ideaBox().value).toBe('做个记账本')
    expect(document.activeElement).not.toBe(ideaBox())
    expect(screen.getByText(t('project.files.again', { names: '样子.png' }))).toBeTruthy()
    // 还没重新放就又关了一次：照样写着。
    await type(ideaBox(), '做个家用记账本'); await wait(500)
    await opening(next.reopened(), [], undefined, bridge)
    expect(screen.getByText(t('project.files.again', { names: '样子.png' }))).toBeTruthy()
    await put('样子.png')
    expect(screen.queryByText(t('project.files.again', { names: '样子.png' }))).toBeNull()
    expect(bridge.begin).not.toHaveBeenCalled()
  })

  it('想法交上去以后马上删掉存着的，重开不会再出现；没交成的还在', async () => {
    const bridge = { begin: vi.fn(async (): Promise<string | null> => null) }, disk = notesDisk()
    await opening(disk, [], undefined, bridge)
    await type(ideaBox(), '做个记账本'); await wait(500)
    await fireAndSettle(screen.getByRole('button', { name: new RegExp(t('dispatch.committee.begin'), 'u') }))
    expect(disk.saved.get('idea')).toEqual({ text: '做个记账本', files: [] })
    bridge.begin.mockResolvedValue('甲')
    await fireAndSettle(screen.getByRole('button', { name: new RegExp(t('dispatch.committee.begin'), 'u') }))
    expect(disk.saved.size).toBe(0)
    await opening(disk.reopened(), [], undefined, bridge)
    expect(ideaBox().value).toBe('')
  })

  it.each(quits)('没答完的题：%s后重开，选过的、自己写的都在；交上去以后不再出现', async (_, quit) => {
    const disk = notesDisk()
    await opening(disk, [asking('甲')], '甲')
    fireEvent.click(choice('团队')); await type(other('花多少？'), '两百以内')
    await settling(async () => { await quit() })
    const next = disk.reopened()
    await opening(next, [asking('甲')], '甲')
    expect([choice('团队').checked, other('花多少？').value]).toEqual([true, '两百以内'])
    expect(calls.meet).not.toHaveBeenCalled()
    await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.ask.go') }))
    expect(calls.meet).toHaveBeenLastCalledWith('甲', { 问: '团队', 钱: '两百以内' })
    expect(next.saved.size).toBe(0)
  })

  it('立项已经往下走了，存着的回答不放回，也不留着', async () => {
    const disk = notesDisk({ 'answers:甲': { answers: { 问: '团队' }, others: {} }, 'revise:乙': { text: '工期短点', open: true, name: '新名字' } })
    await opening(disk, [{ ...base, stage: 'meeting' }, { ...ready, id: '乙', stage: 'started' }], '甲')
    expect(disk.saved.size).toBe(0)
  })

  it.each(quits)('提出修改写了一半：%s后重开还开着、字还在，不抢焦点；交上去以后不再出现', async (_, quit) => {
    const disk = notesDisk()
    await opening(disk, [ready], '甲')
    fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') })); await type(reviseBox()!, '工期压到三天')
    await settling(async () => { await quit() })
    const next = disk.reopened()
    await opening(next, [ready], '甲')
    expect(reviseBox()?.value).toBe('工期压到三天')
    expect(document.activeElement).not.toBe(reviseBox())
    expect(calls.revise).not.toHaveBeenCalled()
    await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.revise.go') }))
    expect(next.saved.size).toBe(0)
    await opening(next.reopened(), [ready], '甲')
    expect(reviseBox()).toBeNull()
  })

  it('批准前改过的项目名，重开后还是他改的那个', async () => {
    const bridge = { ...calls, checkName: vi.fn(async () => 'ok') }, disk = notesDisk()
    const confirm = () => fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.approve') })), name = () => screen.getByRole('textbox', { name: t('dispatch.committee.confirm.name') }) as HTMLInputElement
    await opening(disk, [ready], '甲', bridge)
    await confirm(); await type(name(), '资料册'); await wait(500)
    await opening(disk.reopened(), [ready], '甲', bridge)
    await confirm()
    expect(name().value).toBe('资料册')
  })

  it.each([
    ['想法', 'idea', { text: 3, files: '坏的' }, undefined], ['回答', 'answers:甲', { answers: 5, others: [1] }, '甲'], ['回答的选项已经没有', 'answers:甲', { answers: { 问: '没有这一项', 钱: 7 } }, '甲'], ['修改意见', 'revise:乙', { text: {}, name: 1, open: 'x' }, '乙'],
  ])('存着的%s坏了，页面照常打开', async (_, place, value, to) => {
    await opening(notesDisk({ [place]: value }), [asking('甲'), { ...ready, id: '乙' }], to)
    if (to === undefined) expect(ideaBox().value).toBe('')
    else if (to === '甲') {
      await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.ask.go') }))
      expect(calls.meet).toHaveBeenLastCalledWith('甲', {})
    } else expect(screen.getByRole('button', { name: t('dispatch.committee.revise') })).toBeTruthy()
  })

  it.each([
    ['想法', undefined, () => ideaBox()], ['回答', '甲', () => other('花多少？')], ['修改意见', '乙', () => { if (!reviseBox()) fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') })); return reviseBox()! }],
  ] as const)('%s没存上，就在旁边写明；存上了收起', async (_, to, box) => {
    const disk = notesDisk()
    disk.broken = true
    await opening(disk, [asking('甲'), { ...ready, id: '乙' }], to)
    await type(box(), '写了几个字'); await wait(500)
    expect(screen.getByText(t('dispatch.notes.lost'))).toBeTruthy()
    disk.broken = false
    await type(box(), '写了几个字，又几个'); await wait(500)
    expect(screen.queryByText(t('dispatch.notes.lost'))).toBeNull()
  })
})
