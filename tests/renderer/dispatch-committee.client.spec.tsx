// @vitest-environment jsdom
import { act as settling, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { caseLine, openCase, resetCommitteeMemory } from '../../src/renderer/workbench/DispatchCommittee.tsx'
import { MarkdownDelegateProvider } from '../../src/renderer/primitives/markdown/MarkdownDelegate.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { canAddNote, doneText, formatText, handoffFiles, maxNote, maxNotes, maxResearch, openingText, releaseLine, type CommitteeBridge, type CommitteeCase, type CommitteeSnapshot, type CommitteeView, type ProjectProgress, type ProjectStage, type ResearchWhy } from '../../src/shared/committee.ts'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'
import { Committee } from './committee-page.tsx'
import { notesDisk, quits } from './notes-disk.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
afterEach(() => { cleanup(); resetCommitteeMemory() })
const at = Date.now()
const fireAndSettle = (node: HTMLElement) => settling(async () => { fireEvent.click(node) })
const base = { id: '甲', at, idea: '整理资料', questions: [], answers: [], seats: [], merger: 'claude' as const, replies: {}, files: [], views: {}, picks: {} }
const ready: CommitteeCase = { ...base, stage: 'ready', proposal: {
  version: 1, title: '资料整理', verdict: 'do', reason: '便于查找。', days: { smooth: 3, steady: 5 }, cost: 0, goal: '可检索', done: [{ text: '能找到资料' }], deliver: ['说明书'], disputes: [], skip: [], risk: '延期', risks: [],
  bots: [{ kind: 'lead', name: '总负责', duty: '组织验收', agent: 'claude', model: 'opus', effort: 'default', write: true }],
  milestones: [{ id: '一', title: '查看样稿', day: 1, see: '页面', pass: ['页面显示示例资料'] }, { id: '二', title: '交付', day: 3, see: '成品', pass: ['能看到已保存的资料'] }], spares: [], changes: [], absent: [], opinions: [] } }
const show = (snapshot: Partial<CommitteeSnapshot>) => render(<Committee bridge={{} as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
  snapshot={{ home: '/项目', cases: [], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] }, ...snapshot }} t={t} now={at} />)

it('额度用完的委员不写「可参加」，读不到恢复时间就照实说未知', () => {
  show({ members: [{ agent: 'claude', model: 'fable' }, { agent: 'codex', model: 'gpt', out: true }, { agent: 'antigravity', model: 'gemini', out: true, backAt: at + 60_000 }] })
  expect(screen.getAllByText(t('dispatch.committee.canJoin'))).toHaveLength(1)
  expect(screen.getByText(t('dispatch.committee.outUnknown'))).toBeTruthy()
  expect(screen.getByText(/额度用完，.*\d+:\d+ 恢复/u)).toBeTruthy()
})

it('刚换过人的岗位标成刚改的，批准以后不再标', () => {
  const lead = ready.proposal!.bots[0]!, item = { ...ready, proposal: { ...ready.proposal!, version: 2, bots: [lead, { ...lead, kind: 'review' as const, name: '审查', agent: 'codex' as const, changed: true as const }] } }
  openCase('甲')
  const page = show({ cases: [item] })
  const row = () => screen.getByRole('heading', { name: /审查/u })
  expect(row().textContent).toContain(t('dispatch.committee.changed'))
  expect(screen.getByRole('heading', { name: /总负责/u }).textContent).not.toContain(t('dispatch.committee.changed'))
  page.unmount(); openCase('甲')
  show({ cases: [{ ...item, stage: 'started', approved: { at, name: '资料册', dir: '/项目/资料册' }, build: { done: 3 } }] })
  expect(row().textContent).not.toContain(t('dispatch.committee.changed'))
})

it.each(['agents', 'tools'] as const)('现在不能评估时写明原因、停用提交，历史立项仍能点开看（%s）', blocked => {
  const why = t(`dispatch.committee.blocked.${blocked}`)
  openCase(null)
  show({ blocked, cases: [ready] })
  fireEvent.change(screen.getByRole('textbox', { name: t('dispatch.committee.idea') }), { target: { value: '新想法' } })
  expect((screen.getByRole('button', { name: t('dispatch.committee.begin') }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText(why)).toBeTruthy()
  settling(() => openCase('甲'))
  expect(screen.getByText('便于查找。')).toBeTruthy()
  expect(screen.getByText(why)).toBeTruthy()
  for (const key of ['dispatch.committee.approve', 'dispatch.committee.revise'] as const) expect((screen.getByRole('button', { name: t(key) }) as HTMLButtonElement).disabled, key).toBe(true)
})

it.each([
  ['asking', { questions: [{ id: '问', text: '给谁用？', options: ['自己', '团队'] }] }, 'dispatch.committee.ask.go'],
  ['preparing', { paused: true }, 'dispatch.committee.ask.carryOn'], ['scoping', { paused: true }, 'dispatch.committee.ask.carryOn'],
  ['confirming', { research: { question: '有哪些做法？', deep: false, state: 'draft' } }, 'dispatch.committee.research.skip'], ['meeting', { paused: true }, 'dispatch.committee.meet.carryOn'],
  ['waiting', { missing: ['antigravity'] }, 'dispatch.committee.quota.withoutGo'],
  ['building', { approved: { at, name: '资料册', dir: '/项目/资料册' }, build: { done: 1, broken: 'quit' } }, 'dispatch.committee.build.resume'],
] as const)('停在半路的立项也写明为什么现在接不下去（%s）', (stage, more, key) => {
  openCase('甲')
  show({ blocked: 'tools', cases: [{ ...base, stage, ...more } as unknown as CommitteeCase] })
  expect((screen.getByRole('button', { name: t(key) }) as HTMLButtonElement).disabled).toBe(true)
  expect(screen.getByText(t('dispatch.committee.blocked.tools'))).toBeTruthy()
})

const lineOf = (item: CommitteeCase, more: Partial<CommitteeSnapshot> = {}) => caseLine(item, { home: '/项目', cases: [item], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] }, ...more }, t)

it('助手正在改的立项书，状态写正在改，不写「等待审阅」', () => {
  const revising: CommitteeCase = { ...ready, revising: true }
  expect(lineOf(revising)).toBe(t('dispatch.committee.revising'))
  show({ cases: [revising] })
  expect(screen.getByText(t('dispatch.committee.stage.revising')).getAttribute('data-s')).toBe('live')
})

it('提出修改写到一半，输入法选词按 Esc 只取消候选，输入框不收起', () => {
  openCase('甲')
  show({ cases: [ready] })
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') }))
  const input = () => screen.queryByRole('textbox', { name: t('dispatch.committee.revise.label') }) as HTMLTextAreaElement | null
  fireEvent.change(input()!, { target: { value: '工期' } })
  fireEvent.keyDown(input()!, { key: 'Escape', isComposing: true })
  expect(input()?.value).toBe('工期')
  fireEvent.keyDown(input()!, { key: 'Escape' })
  expect(input()).toBeNull()
})

const asking = (id: string): CommitteeCase => ({ ...base, id, stage: 'asking', questions: [{ id: '问', text: '给谁用？', options: ['自己', '团队'] }, { id: '钱', text: '花多少？', options: ['不花', '一百'] }] })
const choice = (name: string) => screen.getByRole('radio', { name }) as HTMLInputElement
const other = (question: string) => screen.getByRole('textbox', { name: t('dispatch.committee.ask.otherLabel', { question }) }) as HTMLInputElement
const reviseBox = () => screen.queryByRole('textbox', { name: t('dispatch.committee.revise.label') }) as HTMLTextAreaElement | null
const withoutProposal = ({ proposal: _, ...item }: CommitteeCase): CommitteeCase => item
const calls = { meet: vi.fn(async () => true), lookup: vi.fn(async (..._: unknown[]) => true), shelve: vi.fn(async () => true), revise: vi.fn(async () => true), drop: vi.fn(async () => true) }
const showing = (cases: CommitteeCase[]) => render(<Committee bridge={calls as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
  snapshot={{ home: '/项目', cases, waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} t={t} now={at} />)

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

it('修改意见正在交时不收新的字；换页回来接着写的，交成以后也留着', async () => {
  let done!: (ok: boolean) => void
  calls.revise.mockImplementationOnce(() => new Promise<boolean>(resolve => { done = resolve }))
  openCase('甲')
  const page = showing([ready])
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') }))
  fireEvent.change(reviseBox()!, { target: { value: '版本一' } })
  await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.revise.go') }))
  expect(reviseBox()!.disabled).toBe(true)
  page.unmount(); openCase('甲'); showing([ready])
  fireEvent.change(reviseBox()!, { target: { value: '版本一加上附录' } })
  await settling(async () => done(true))
  expect(reviseBox()?.value).toBe('版本一加上附录')
})

it('批准还没返回时换页去写的修改意见，批准成功后还留着', () => {
  openCase('甲')
  const page = showing([ready])
  fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') }))
  fireEvent.change(reviseBox()!, { target: { value: '再加一条' } })
  page.unmount(); showing([{ ...ready, stage: 'started', approved: { at, name: '资料册', dir: '/项目/资料册' }, build: { done: 3 } }]).unmount()
  showing([ready])
  expect(reviseBox()?.value).toBe('再加一条')
})

const view = (opinion: string): CommitteeView => ({ opinion, verdict: 'smaller', scope: '只做检索', milestones: ['先看样稿'], bots: ['总负责'], risks: ['资料太散'], cost: 30, answers: '先给自己用' })
const seat = (agent: 'claude' | 'codex' | 'antigravity', state: CommitteeCase['seats'][number]['state']) => ({ agent, model: '最新版', state })
const meeting: CommitteeCase = { ...base, stage: 'meeting', since: at - 60_000, seats: [seat('claude', 'done'), seat('codex', 'reading'), seat('antigravity', 'reading')], views: { claude: view('先做检索，标签以后再加。') } }
const opinion = (name: string) => screen.queryByRole('article', { name })
const noteBox = () => screen.queryByRole('textbox', { name: t('dispatch.committee.brief.notes') }) as HTMLTextAreaElement | null

it('交回一家意见就显示一家，没交的只留占位，不念给读屏的人听', () => {
  openCase('甲')
  const page = showing([meeting])
  expect(opinion('Claude Code')!.textContent).toContain('先做检索，标签以后再加。')
  expect(opinion('Codex')!.textContent).toContain(t('dispatch.committee.meet.reading'))
  expect([...opinion('Codex')!.querySelectorAll('p, li')].filter(node => !node.closest('[aria-hidden]'))).toEqual([])
  page.unmount(); openCase('甲')
  showing([{ ...meeting, seats: [seat('claude', 'done'), seat('codex', 'done'), seat('antigravity', 'reading')], views: { ...meeting.views, codex: view('可以做，先定好目录。') } }])
  expect(opinion('Codex')!.textContent).toContain('可以做，先定好目录。')
  expect(opinion('Claude Code')!.textContent).toContain('先做检索，标签以后再加。')
})

it('没参加的委员不占一列，在后面写明', () => {
  openCase('甲')
  showing([{ ...meeting, seats: [seat('claude', 'done'), seat('codex', 'reading'), seat('antigravity', 'absent')] }])
  expect(screen.getAllByRole('article')).toHaveLength(2)
  expect(opinion('Antigravity')).toBeNull()
  expect(screen.getByText(t('dispatch.committee.views.absent', { agents: 'Antigravity' }))).toBeTruthy()
})

describe('各家都评估完、只差汇总', () => {
  const all: CommitteeCase = { ...meeting, seats: [seat('claude', 'done'), seat('codex', 'done'), seat('antigravity', 'done')], views: { claude: view('甲见'), codex: view('乙见'), antigravity: view('丙见') } }
  const step = () => document.querySelector('[aria-current="step"]')!.textContent
  const quota = (item: CommitteeCase) => { cleanup(); openCase('甲'); return show({ cases: [item], members: [{ agent: 'claude', model: '最新版', out: true }, { agent: 'codex', model: '最新版' }, { agent: 'antigravity', model: '最新版' }] }) }

  it('Claude 的额度在汇总时用完：不说缺它的意见，不等的话由 Codex 汇总', () => {
    const page = quota({ ...all, stage: 'waiting', since: undefined, missing: ['claude'] } as unknown as CommitteeCase)
    expect(step()).toBe(t('dispatch.committee.step.assess'))
    expect(page.container.textContent).not.toMatch(/缺少|立项书会注明|先由两家评估|开始评估/u)
    expect(screen.getByRole('button', { name: t('dispatch.committee.quota.byCodexGo') })).toBeTruthy()
  })

  it('没交意见的那家额度用完，仍写明缺少它的意见；已交的不算缺', () => {
    quota({ ...all, stage: 'waiting', seats: [seat('claude', 'done'), seat('codex', 'done'), seat('antigravity', 'reading')], missing: ['claude', 'antigravity'] })
    expect(step()).toBe(t('dispatch.committee.step.assess'))
    expect(screen.getByText(t('dispatch.committee.quota.withoutNote', { agent: 'Antigravity' }))).toBeTruthy()
  })

  it('问题还没整理好额度就用完：进度停在「回答问题」，答完以后用完的停在「查资料」，不写立项书几点完成', () => {
    const page = quota({ ...base, stage: 'waiting', missing: ['claude'] })
    expect(step()).toBe(t('dispatch.committee.step.answer'))
    expect(page.container.textContent).toContain(t('dispatch.committee.quota.lineAsk'))
    expect(page.container.textContent).not.toContain(t('dispatch.committee.quota.lineEnd'))
    quota({ ...base, stage: 'waiting', missing: ['claude'], questions: [{ id: '问', text: '给谁用？', options: ['自己', '团队'] }] })
    expect(step()).toBe(t('dispatch.committee.step.research'))
  })

  it.each([[{ paused: true }, 'mergePaused'], [{ paused: true, trouble: true }, 'mergeTrouble']] as const)('汇总停在半路：进度仍在「分别评估」，补充说明写汇总时考虑（%o）', (more, key) => {
    const item = { ...all, ...more, since: undefined } as unknown as CommitteeCase
    openCase('甲')
    const page = showing([item])
    expect(step()).toBe(t('dispatch.committee.step.assess'))
    expect(screen.getByText(t(`dispatch.committee.meet.${key}`))).toBeTruthy()
    expect(screen.getByRole('button', { name: t('dispatch.committee.meet.carryOnMerge') })).toBeTruthy()
    expect(screen.getByText(t('dispatch.committee.note.after'))).toBeTruthy()
    expect(page.container.textContent).not.toMatch(/只补充未完成|分钟/u)
  })
})

it('文档写好以后的立项书：右边写每个阶段哪天交付、只渲染一份，不写没有来源的进度；三家意见整份放在一起', () => {
  const item: CommitteeCase = { ...ready, stage: 'started', approved: { at, name: '资料册', dir: '/项目/资料册' }, build: { done: 3 },
    views: { claude: view('甲见'), codex: view('乙见'), antigravity: view('丙见') },
    proposal: { ...ready.proposal!, bots: [{ kind: 'lead', name: '总负责', duty: '组织验收', agent: 'claude', model: 'opus', effort: 'high', write: true }] } }
  openCase('甲')
  const page = render(<Committee bridge={{} as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
    snapshot={{ home: '/项目', cases: [item], waiting: [], members: [], busy: false, models: { claude: [{ id: 'opus', name: 'Opus', efforts: ['high'] }], codex: [], antigravity: [] } }} t={t} now={at} />)
  const track = screen.getByRole('heading', { name: t('dispatch.committee.track') }).closest('section')!
  const rows = within(track).getAllByRole('listitem')
  expect(rows).toHaveLength(item.proposal!.milestones.length)
  for (const row of rows) { expect(row.textContent).toContain('交付'); expect(row.hasAttribute('data-state')).toBe(false) }
  expect(rows[0]!.textContent).toContain('查看样稿')
  expect(within(track.parentElement!).getByRole('heading', { name: t('dispatch.committee.brief') })).toBeTruthy()
  expect(within(screen.getByRole('heading', { name: t('dispatch.committee.views') }).closest('section')!).getAllByRole('article')).toHaveLength(3)
  expect(page.container.querySelector('[data-continued]')).toBeNull()
  // 圆点用不换行空格粘在前一段后面，折行时不落到下一行开头。
  expect(page.container.textContent).toContain('Claude Code\u00A0· Opus\u00A0· 思考 深')
  expect(page.container.textContent).not.toContain(' · ')
})

it('立项书宽侧栏：三家意见时第三家续到第三栏且不重复标题，两家及以下不挂续接标记', () => {
  const twoViews: CommitteeCase = { ...ready, views: { claude: view('甲见'), codex: view('乙见') } }
  const threeViews: CommitteeCase = { ...ready, views: { claude: view('甲见'), codex: view('乙见'), antigravity: view('丙见') } }
  openCase('甲')
  const page3 = show({ cases: [threeViews] })
  expect(screen.getAllByRole('heading', { name: t('dispatch.committee.views') })).toHaveLength(1)
  expect(page3.container.querySelectorAll('[data-continued]')).toHaveLength(1)
  expect(page3.container.querySelector('[data-continued]')!.textContent).toContain('Antigravity')
  page3.unmount()

  openCase('甲')
  const page2 = show({ cases: [twoViews] })
  expect(screen.getAllByRole('heading', { name: t('dispatch.committee.views') })).toHaveLength(1)
  expect(page2.container.querySelectorAll('[data-continued]')).toHaveLength(0)
})

it.each([
  ['建议缩小范围。他说「先看看。」再定！\n每月约 3.5 元，可以接受', ['建议缩小范围。', '他说「先看看。」再定！', '每月约 3.5 元，可以接受']],
  ['建议把「先试用。再付费。」写进说明。风险可控。', ['建议把「先试用。再付费。」写进说明。', '风险可控。']],
  ['建议先试点. 每月约 3.5 元. 见 https://a.cn/?b=1 这页.', ['建议先试点.', '每月约 3.5 元.', '见 https://a.cn/?b=1 这页.']],
])('委员的总结一句一条，评估中和立项书两页一样：%s', (text, points) => {
  const listed = () => [...document.querySelectorAll('ol[class*="points"]')].map(list => [...list.children].map(item => item.textContent))
  openCase('甲')
  const page = showing([{ ...meeting, seats: [seat('claude', 'done'), seat('codex', 'done')], views: { claude: view(text), codex: view(text) } }])
  expect(listed()).toEqual([points, points])
  page.unmount()
  openCase('甲')
  showing([{ ...ready, views: { claude: view(text), codex: view(text) } }])
  expect(listed()).toEqual([points, points])
})

it('意见放得下时没有「展开全文」，放不下才出现，点开看全文', () => {
  const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.textContent === '很长的意见' ? 400 : 0 })
  openCase('甲')
  showing([{ ...meeting, views: { claude: { ...view('可以做。先做检索。'), scope: '很长的意见' } } }])
  const more = within(opinion('Claude Code')!).getAllByRole('button', { name: t('dispatch.decisions.unfold') })
  expect(more).toHaveLength(1)
  fireEvent.click(more[0]!)
  expect(screen.getByText('很长的意见').hasAttribute('data-fold')).toBe(false)
  expect(screen.getByRole('button', { name: t('dispatch.decisions.fold') })).toBeTruthy()
  height.mockRestore()
})

describe('评估期间补充说明', () => {
  const note = vi.fn(async () => true), bridge = { ...calls, note }
  const go = () => screen.getByRole('button', { name: t('dispatch.committee.note.go') }) as HTMLButtonElement
  const showNote = (item: CommitteeCase, disk = notesDisk()) => { openCase(item.id); return opening(disk, [item], item.id, bridge) }
  beforeEach(() => { note.mockReset(); note.mockResolvedValue(true) })

  it('回车交上去，马上清空；没交成放回来，这期间又写的接在后面', async () => {
    await showNote(meeting)
    let done!: (ok: boolean) => void
    note.mockImplementationOnce(() => new Promise<boolean>(resolve => { done = resolve }))
    await type(noteBox()!, '先只给自己用')
    await settling(async () => { fireEvent.keyDown(noteBox()!, { key: 'Enter' }) })
    expect(note).toHaveBeenLastCalledWith('甲', '先只给自己用')
    expect(noteBox()!.value).toBe('')
    await type(noteBox()!, '不用做手机版')
    await settling(async () => { done(false) })
    expect(noteBox()!.value).toBe('先只给自己用\n不用做手机版')
    await fireAndSettle(go())
    expect(note).toHaveBeenLastCalledWith('甲', '先只给自己用\n不用做手机版')
    expect(noteBox()!.value).toBe('')
  })

  it('没交成时已经换过一页：字放回到现在这个输入框，接着写不会盖掉', async () => {
    const disk = notesDisk()
    await showNote(meeting, disk)
    let done!: (ok: boolean) => void
    note.mockImplementationOnce(() => new Promise<boolean>(resolve => { done = resolve }))
    await type(noteBox()!, '先只给自己用')
    await fireAndSettle(go())
    await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.drop') }))
    await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.drop.no') }))
    expect(noteBox()!.value).toBe('')
    await settling(async () => { done(false) })
    expect(noteBox()!.value).toBe('先只给自己用')
  })

  it('两段拼起来超过五百字：写明现在几个字，删短以前不能提交，补充和修改意见都一样', async () => {
    const long = '字'.repeat(maxNote + 1), says = t('dispatch.committee.tooLong', { max: maxNote, n: maxNote + 1 })
    await showNote(meeting, notesDisk({ 'note:甲': { text: long } }))
    expect(screen.getByText(says)).toBeTruthy()
    expect(go().disabled).toBe(true)
    fireEvent.keyDown(noteBox()!, { key: 'Enter' })
    expect(note).not.toHaveBeenCalled()
    await type(noteBox()!, long.slice(1))
    expect([go().disabled, screen.queryByText(/请删减后再提交/u)]).toEqual([false, null])
    await showNote(ready, notesDisk({ 'revise:甲': { text: long, open: true } }))
    expect(screen.getByText(says)).toBeTruthy()
    expect((screen.getByRole('button', { name: t('dispatch.committee.revise.go') }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('读屏停在输入框时也念得到那句提示', async () => {
    await showNote(meeting)
    const ids = noteBox()!.getAttribute('aria-describedby')!.split(' ')
    expect(ids.map(id => document.getElementById(id)?.textContent)).toContain(t('dispatch.committee.note.during'))
  })

  it('输入法选词时回车、Shift 加回车都不提交', async () => {
    await showNote(meeting)
    await type(noteBox()!, '先只给')
    fireEvent.keyDown(noteBox()!, { key: 'Enter', isComposing: true })
    fireEvent.keyDown(noteBox()!, { key: 'Enter', shiftKey: true })
    expect(note).not.toHaveBeenCalled()
    expect(noteBox()!.value).toBe('先只给')
  })

  it.each([
    [{ stage: 'preparing' }, 'before'], [{ stage: 'meeting' }, 'during'], [{ stage: 'meeting', merging: true }, 'merging'], [{ stage: 'meeting', paused: true }, 'paused'],
  ] as const)('按现在到了哪一步说明补充会怎么用（%o）', async (more, key) => {
    await showNote({ ...meeting, ...more })
    expect(screen.getByText(t(`dispatch.committee.note.${key}`))).toBeTruthy()
  })

  it('满十条以后不能再补充，写明原因', async () => {
    const notes = Array.from({ length: maxNotes }, (_, i) => ({ at: at + i, text: `第 ${i + 1} 条补充` }))
    await showNote({ ...meeting, notes: notes.slice(1) })
    expect(noteBox()!.disabled).toBe(false)
    await showNote({ ...meeting, notes })
    expect([noteBox()!.disabled, go().disabled]).toEqual([true, true])
    expect(screen.getByText(t('dispatch.committee.note.full', { n: maxNotes }))).toBeTruthy()
    expect(screen.getByText('第 10 条补充')).toBeTruthy()
  })
})

/** 重新打开监控台：记在页面里的全没了，只剩存着的那些。 */
const opening = async (disk: ReturnType<typeof notesDisk>, cases: CommitteeCase[], to?: string, bridge: object = calls) => {
  cleanup(); resetCommitteeMemory()
  openCase(to ?? null)
  await settling(async () => { render(<Committee bridge={bridge as CommitteeBridge} voice={{ onHearing: () => () => {}, project: disk.project } as unknown as DispatchBridge}
    snapshot={{ home: '/项目', cases, waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} t={t} now={at} />) })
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

  it('立项已经往下走了，存着的回答和项目名不留着，没交的修改意见留着', async () => {
    const disk = notesDisk({ 'answers:甲': { answers: { 问: '团队' }, others: {} }, 'revise:乙': { text: '工期短点', open: true, name: '新名字' } })
    await opening(disk, [{ ...base, stage: 'meeting' }, { ...ready, id: '乙', stage: 'started', approved: { at, name: '资料册', dir: '/项目/资料册' }, build: { done: 3 } }], '甲')
    expect([...disk.saved.keys()]).toEqual(['revise:乙'])
    expect(disk.saved.get('revise:乙')).toMatchObject({ text: '工期短点' })
    expect(disk.saved.get('revise:乙')).not.toHaveProperty('name')
  })

  it.each(quits)('没交的补充说明：%s后重开字还在，不自己交；交上去以后不再出现', async (_, quit) => {
    const bridge = { ...calls, note: vi.fn(async () => true) }, disk = notesDisk()
    await opening(disk, [meeting], '甲', bridge)
    await type(noteBox()!, '先只给自己用')
    await settling(async () => { await quit() })
    const next = disk.reopened()
    await opening(next, [meeting], '甲', bridge)
    expect(noteBox()!.value).toBe('先只给自己用')
    expect(bridge.note).not.toHaveBeenCalled()
    await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.note.go') }))
    expect(next.saved.size).toBe(0)
  })

  it('交上去、后台还没说收下：框里清空，存着的还留着，这时断电也不丢；收下了才删，这期间又写的照样存', async () => {
    const note = vi.fn(async () => true), bridge = { ...calls, note }, go = () => screen.getByRole('button', { name: t('dispatch.committee.note.go') }), disk = notesDisk()
    await opening(disk, [meeting], '甲', bridge)
    let done!: (ok: boolean) => void
    note.mockImplementationOnce(() => new Promise<boolean>(resolve => { done = resolve }))
    await type(noteBox()!, '先只给自己用'); await wait(500)
    await fireAndSettle(go())
    expect([noteBox()!.value, disk.saved.get('note:甲')]).toEqual(['', { text: '先只给自己用' }])
    await opening(disk.reopened(), [meeting], '甲', bridge)
    expect(noteBox()!.value).toBe('先只给自己用')
    await settling(async () => { done(true) })
    // 又写的一句和正在交的一起存；收下以后只剩又写的。
    const next = notesDisk()
    await opening(next, [meeting], '甲', bridge)
    note.mockImplementationOnce(() => new Promise<boolean>(resolve => { done = resolve }))
    await type(noteBox()!, '先只给自己用'); await fireAndSettle(go())
    await type(noteBox()!, '不用做手机版'); await wait(500)
    expect(next.saved.get('note:甲')).toEqual({ text: '先只给自己用\n不用做手机版' })
    await settling(async () => { done(true) })
    expect([noteBox()!.value, next.saved.get('note:甲')]).toEqual(['不用做手机版', { text: '不用做手机版' }])
  })

  it('立项书写好时还没交的补充，接到「提出修改」里打开；重开还在，补充那份不留着', async () => {
    const disk = notesDisk()
    await opening(disk, [meeting], '甲')
    await type(noteBox()!, '先只给自己用'); await wait(500)
    const next = disk.reopened()
    await opening(next, [ready], '甲')
    expect(noteBox()).toBeNull()
    expect(reviseBox()?.value).toBe('先只给自己用')
    expect(calls.revise).not.toHaveBeenCalled()
    await wait(500)
    expect([...next.saved]).toEqual([['revise:甲', { text: '先只给自己用', open: true }]])
    await opening(next.reopened(), [ready], '甲')
    expect(reviseBox()?.value).toBe('先只给自己用')
  })

  it('页面开着时立项书写好了，写到一半的补充也接过去，不盖掉已写的修改意见', async () => {
    const disk = notesDisk({ 'note:甲': { text: '后写的补充' }, 'revise:甲': { text: '先写的意见', open: false } })
    await opening(disk, [ready], '甲')
    expect(reviseBox()?.value).toBe('先写的意见\n后写的补充')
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
    ['想法', 'idea', { text: 3, files: '坏的' }, undefined], ['回答', 'answers:甲', { answers: 5, others: [1] }, '甲'], ['回答的选项已经没有', 'answers:甲', { answers: { 问: '没有这一项', 钱: 7 } }, '甲'], ['修改意见', 'revise:乙', { text: {}, name: 1, open: 'x' }, '乙'], ['补充说明', 'note:乙', { text: 5 }, '乙'],
  ])('存着的%s坏了，页面照常打开', async (_, place, value, to) => {
    await opening(notesDisk({ [place]: value }), [asking('甲'), { ...ready, id: '乙' }], to)
    if (to === undefined) expect(ideaBox().value).toBe('')
    else if (to === '甲') {
      await fireAndSettle(screen.getByRole('button', { name: t('dispatch.committee.ask.go') }))
      expect(calls.meet).toHaveBeenLastCalledWith('甲', {})
    } else expect(screen.getByRole('button', { name: t('dispatch.committee.revise') })).toBeTruthy()
  })

  it.each([
    ['想法', undefined, () => ideaBox()], ['回答', '甲', () => other('花多少？')], ['补充说明', '甲', () => noteBox()!], ['修改意见', '乙', () => { if (!reviseBox()) fireEvent.click(screen.getByRole('button', { name: t('dispatch.committee.revise') })); return reviseBox()! }],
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

describe('评估前查资料', () => {
  const draft = { question: '社区旧书交换网站有哪些现成做法？', deep: false, state: 'draft' } as const
  const withDraft = (more: Partial<CommitteeCase> = {}): CommitteeCase => ({ ...asking('甲'), stage: 'confirming', replies: { 问: '团队' }, research: draft, ...more })
  const running: CommitteeCase = { ...asking('甲'), stage: 'researching', replies: { 问: '团队' }, research: { ...draft, state: 'running', at: at - 5 * 60_000 } }
  const report = '## 结论\n\n先做预约领取。来源：[旧书调查](https://example.com/books)'
  const done = { ...draft, state: 'done', at, text: report } as const
  const button = (key: Parameters<WorkbenchText>[0]) => screen.queryByRole('button', { name: t(key) }) as HTMLButtonElement | null
  const box = () => screen.queryByRole('textbox', { name: t('dispatch.committee.research.question') }) as HTMLTextAreaElement | null
  const step = () => document.querySelector('[aria-current="step"]')!.textContent
  const bridge = { ...calls, carryOn: vi.fn(async () => true) }
  const openExternal = vi.fn()
  const put = (item: CommitteeCase, more: Partial<CommitteeSnapshot> = {}) => {
    cleanup(); openCase(item.id)
    return render(<MarkdownDelegateProvider openExternalLink={openExternal}><Committee bridge={bridge as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
      snapshot={{ home: '/项目', cases: [item], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] }, ...more }} t={t} now={at} /></MarkdownDelegateProvider>)
  }
  beforeEach(() => { for (const call of [...Object.values(calls), bridge.carryOn, openExternal]) call.mockClear() })

  it('改过的问题和查法一起发；默认是普通查，写明只发这一句', async () => {
    put(withDraft())
    expect([box()!.value, box()!.maxLength, choice(t('dispatch.committee.research.quick')).checked]).toEqual([draft.question, maxResearch, true])
    expect(document.getElementById(box()!.getAttribute('aria-describedby')!)!.textContent).toBe(t('dispatch.committee.research.private'))
    expect(step()).toBe(t('dispatch.committee.step.research'))
    fireEvent.click(choice(t('dispatch.committee.research.deep')))
    fireEvent.change(box()!, { target: { value: '  ' } })
    expect([button('dispatch.committee.research.go')!.disabled, button('dispatch.committee.research.skip')!.disabled]).toEqual([true, false])
    fireEvent.change(box()!, { target: { value: ' 旧书交换有哪些做法？ ' } })
    await fireAndSettle(button('dispatch.committee.research.go')!)
    expect(calls.lookup).toHaveBeenLastCalledWith('甲', { question: '旧书交换有哪些做法？', deep: true })
  })

  it('正在交的时候再点、再改都不算数，交完不会把后写的弄丢', async () => {
    const reply = Promise.withResolvers<boolean>()
    calls.lookup.mockImplementationOnce(() => reply.promise)
    put(withDraft())
    fireEvent.click(button('dispatch.committee.research.go')!)
    fireEvent.click(button('dispatch.committee.research.go')!); fireEvent.click(button('dispatch.committee.research.skip')!)
    fireEvent.change(box()!, { target: { value: '后来又写的' } }); fireEvent.click(choice(t('dispatch.committee.research.deep')))
    expect(calls.lookup).toHaveBeenCalledTimes(1)
    expect([box()!.value, choice(t('dispatch.committee.research.deep')).checked]).toEqual([draft.question, false])
    await settling(async () => reply.resolve(false))
    expect(screen.getByText(t('dispatch.committee.research.refused'))).toBeTruthy()
    fireEvent.change(box()!, { target: { value: '改好的' } })
    expect(box()!.value).toBe('改好的')
  })

  it('交成了、页面还没读到下一步时，也不收新的改动', async () => {
    put(withDraft())
    await fireAndSettle(button('dispatch.committee.research.go')!)
    fireEvent.change(box()!, { target: { value: '后来又写的' } }); fireEvent.click(button('dispatch.committee.research.skip')!)
    expect([box()!.value, calls.lookup.mock.calls.length]).toEqual([draft.question, 1])
    // 换页回来先拿到的还是旧的样子，照样不收：收了会在读到下一步时跟着清掉。
    cleanup(); put(withDraft())
    fireEvent.change(box()!, { target: { value: '换页回来写的' } })
    expect(box()!.value).toBe(draft.question)
    // 读到它往下走了，下次再问到时照常能写、能交。
    cleanup(); put({ ...meeting, id: withDraft().id })
    cleanup(); put(withDraft())
    fireEvent.change(box()!, { target: { value: '又问到时写的' } })
    expect(box()!.value).toBe('又问到时写的')
    await fireAndSettle(button('dispatch.committee.research.go')!)
    expect(calls.lookup).toHaveBeenCalledTimes(2)
  })

  it('没交成时已经换到别的立项，不把提示显示在那一份上', async () => {
    const reply = Promise.withResolvers<boolean>()
    calls.lookup.mockImplementationOnce(() => reply.promise)
    put(withDraft())
    fireEvent.click(button('dispatch.committee.research.go')!)
    settling(() => openCase('乙'))
    await settling(async () => reply.resolve(false))
    expect(screen.queryByText(t('dispatch.committee.research.refused'))).toBeNull()
  })

  it('框里看到的换行和发出去的一样', async () => {
    put(withDraft({ research: { ...draft, question: '第一行\r\n第二行' } }))
    await fireAndSettle(button('dispatch.committee.research.go')!)
    expect(calls.lookup.mock.lastCall![1]).toEqual({ question: '第一行\n第二行', deep: false })
  })

  it('资料里夹着网页标记时照字面显示，不丢内容', () => {
    const page = put({ ...meeting, research: { ...done, text: '<table><tr><td>每月 30 元</td></tr></table>\n\n<script>alert(1)</script>' } })
    expect(page.container.textContent).toContain('每月 30 元')
    expect(page.container.querySelector('script')).toBeNull()
  })

  it('不查就传 null', async () => {
    put(withDraft())
    await fireAndSettle(button('dispatch.committee.research.skip')!)
    expect(calls.lookup).toHaveBeenLastCalledWith('甲', null)
  })

  it('追问那一页只管问题；没有问题可答，也能直接继续', async () => {
    put({ ...asking('甲'), research: draft })
    expect([box(), button('dispatch.committee.research.go'), button('dispatch.committee.research.skip')]).toEqual([null, null, null])
    await fireAndSettle(button('dispatch.committee.ask.go')!)
    expect(calls.meet.mock.lastCall).toEqual(['甲', {}])
    cleanup(); const page = put({ ...asking('丙'), questions: [] })
    expect(screen.getByText(t('dispatch.committee.ask.titleStart'))).toBeTruthy()
    expect(page.container.textContent).not.toMatch(/0 个问题|未选择的问题/u)
    await fireAndSettle(button('dispatch.committee.ask.start')!)
    expect([calls.meet.mock.calls.length, calls.meet.mock.lastCall]).toEqual([2, ['丙', {}]])
  })

  it('正在准备要查的问题：写明在做什么；停在半路时能继续', async () => {
    const item: CommitteeCase = { ...asking('甲'), stage: 'scoping', since: at - 60_000 }
    put(item)
    expect([screen.getByRole('status').textContent, step()]).toEqual([t('dispatch.committee.research.scoping'), t('dispatch.committee.step.research')])
    expect(button('dispatch.committee.ask.carryOn')).toBeNull()
    put({ ...item, paused: true })
    expect(screen.getByText(t('dispatch.committee.research.paused'))).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.ask.carryOn')!)
    expect(bridge.carryOn).toHaveBeenLastCalledWith('甲')
  })

  it('还没定查什么时可以搁置；搁置以后写明回答都在，能接着来', async () => {
    put(withDraft())
    await fireAndSettle(button('dispatch.committee.shelve')!)
    expect(calls.shelve).toHaveBeenLastCalledWith('甲')
    put(withDraft({ stage: 'shelved' }))
    expect(screen.getByText(t('dispatch.committee.research.shelvedNote'))).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.research.unshelve')!)
    expect(bridge.carryOn).toHaveBeenLastCalledWith('甲')
  })

  it('名额满了照样能查、能跳过，排着等评估；工具不能用时两个都拦', () => {
    put(withDraft(), { busy: true })
    expect([button('dispatch.committee.research.go')!.disabled, button('dispatch.committee.research.skip')!.disabled]).toEqual([false, false])
    put(withDraft(), { busy: true, blocked: 'tools' })
    expect([button('dispatch.committee.research.go')!.disabled, button('dispatch.committee.research.skip')!.disabled]).toEqual([true, true])
    expect(screen.getByText(t('dispatch.committee.blocked.tools'))).toBeTruthy()
  })

  it('没发出去：写明问题里可能有不能发的内容，改的字还在；跳过没成的仍是原来那句', async () => {
    put(withDraft())
    fireEvent.change(box()!, { target: { value: '问问张三' } })
    calls.lookup.mockResolvedValueOnce(false)
    await fireAndSettle(button('dispatch.committee.research.go')!)
    expect(screen.getByRole('alert').textContent).toBe(t('dispatch.committee.research.refused'))
    expect(box()!.value).toBe('问问张三')
    calls.lookup.mockResolvedValueOnce(false)
    await fireAndSettle(button('dispatch.committee.research.skip')!)
    expect(screen.getByRole('alert').textContent).toBe(t('dispatch.committee.failed'))
  })

  it('上次改的问题晚读回来时，和刚写的都留着', async () => {
    const saved = { answers: {}, others: {}, question: '上次改的问题' }, disk = notesDisk({ 'answers:甲': saved }), late = Promise.withResolvers<{ place: string; value: object }[]>()
    vi.mocked(disk.project.notes!).mockImplementationOnce((() => late.promise) as never)
    await opening(disk, [withDraft()], '甲')
    await type(box()!, '刚写的问题')
    await settling(async () => late.resolve([{ place: 'answers:甲', value: saved }]))
    expect(box()!.value).toBe('上次改的问题\n刚写的问题')
  })

  it('改过的问题和查法：换页、重开后都在，交上去就清掉；以前存的没有这两项也读得出来', async () => {
    vi.useFakeTimers()
    try {
      const disk = notesDisk()
      await opening(disk, [withDraft()], '甲')
      await type(box()!, '旧书交换怎么运营？'); fireEvent.click(choice(t('dispatch.committee.research.deep')))
      await wait(500)
      expect(disk.saved.get('answers:甲')).toEqual({ answers: {}, others: {}, question: '旧书交换怎么运营？', deep: true })
      put(withDraft())
      expect([box()!.value, choice(t('dispatch.committee.research.deep')).checked]).toEqual(['旧书交换怎么运营？', true])
      const next = disk.reopened()
      await opening(next, [withDraft()], '甲')
      expect([box()!.value, choice(t('dispatch.committee.research.deep')).checked]).toEqual(['旧书交换怎么运营？', true])
      await fireAndSettle(button('dispatch.committee.research.go')!)
      expect(next.saved.size).toBe(0)
      await opening(notesDisk({ 'answers:甲': { answers: { 问: '团队' }, others: {} } }), [withDraft()], '甲')
      expect([box()!.value, choice(t('dispatch.committee.research.quick')).checked]).toEqual([draft.question, true])
      await opening(notesDisk({ 'answers:甲': { answers: {}, others: {}, question: 3, deep: 'x' } }), [withDraft()], '甲')
      expect([box()!.value, choice(t('dispatch.committee.research.quick')).checked]).toEqual([draft.question, true])
      const gone = notesDisk({ 'answers:甲': { answers: {}, others: {}, question: '旧的', deep: true } })
      await opening(gone, [meeting], '甲')
      expect(gone.saved.size).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('正在查：写明查了多久、查的哪一句，可以不等，也能补充和取消', async () => {
    const page = put(running)
    expect(screen.getByText(t('dispatch.committee.research.running'))).toBeTruthy()
    expect(page.container.textContent).toContain(t('dispatch.committee.spent', { span: t('dispatch.time.minutes', { m: 5 }) }))
    expect(screen.getByText(draft.question)).toBeTruthy()
    expect(screen.getByText(t('dispatch.committee.research.quickNote'))).toBeTruthy()
    expect(step()).toBe(t('dispatch.committee.step.research'))
    expect(canAddNote('researching') && noteBox() && button('dispatch.committee.drop')).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.research.stop')!)
    expect(bridge.carryOn).toHaveBeenLastCalledWith('甲')
    put({ ...running, research: { ...running.research!, deep: true } })
    expect(screen.getByText(t('dispatch.committee.research.deepNote'))).toBeTruthy()
  })

  it.each([[done, 'queued', 'rowResearched'], [{ ...draft, state: 'failed', at, why: 'busy' }, 'queuedFailed', 'rowResearchFailed'], [{ ...draft, state: 'skipped' }, 'queuedSkipped', 'rowQueued']] as const)('查完等空位：没有「不等了」，标题和左栏照实写（%#）', (research, title, line) => {
    const item: CommitteeCase = { ...running, research }, page = put(item, { busy: true })
    expect(button('dispatch.committee.research.stop')).toBeNull()
    expect(screen.getByText(t(`dispatch.committee.research.${title}`))).toBeTruthy()
    expect(screen.getByText(t('dispatch.committee.stage.queued'))).toBeTruthy()
    expect(page.container.textContent).not.toContain(t('dispatch.committee.stage.researching'))
    expect(lineOf(item)).toBe(t(`dispatch.committee.${line}`))
  })

  const approved = { at, name: '资料册', dir: '/项目/资料册' }
  it.each<[string, CommitteeCase]>([
    ['等空位', running], ['等额度', { ...base, stage: 'waiting', missing: ['codex'] }], ['评估中', meeting], ['待审阅', ready],
    ['搁置', { ...ready, stage: 'shelved' }], ['创建中', { ...ready, stage: 'building', approved, build: { done: 1 } }], ['文档写好', { ...ready, stage: 'started', approved, build: { done: 3 } }],
  ])('查到的资料一直看得到，来源点了用系统浏览器打开（%s）', async (_, item) => {
    put({ ...item, research: done })
    expect(screen.getByRole('heading', { name: t('dispatch.committee.research.found') })).toBeTruthy()
    expect(screen.getByRole('heading', { name: '结论' })).toBeTruthy()
    await fireAndSettle(screen.getByRole('link', { name: '旧书调查' }))
    expect(openExternal).toHaveBeenLastCalledWith('https://example.com/books')
  })

  it.each<[string, CommitteeCase, boolean]>([
    ['有立项书', { ...ready, stage: 'shelved' }, true], ['试用中', { ...ready, stage: 'shelved', trying: { at, until: at + 86_400_000 } }, true],
    ['还没立项书', { ...withoutProposal(ready), stage: 'shelved' }, true], ['没搁置', ready, false],
  ])('搁置了的能删，删之前先问，焦点落在「留着」上（%s）', async (_, item, can) => {
    put(item)
    expect(button('dispatch.committee.delete') !== null).toBe(can)
    if (!can) return
    const before = calls.drop.mock.calls.length
    fireEvent.click(button('dispatch.committee.delete')!)
    expect(document.activeElement).toBe(button('dispatch.committee.delete.no'))
    expect(calls.drop.mock.calls.length).toBe(before)
    fireEvent.click(button('dispatch.committee.delete.no')!)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    fireEvent.click(button('dispatch.committee.delete')!)
    // 双击第二下不算确认。
    fireEvent.click(button('dispatch.committee.delete')!, { detail: 2 })
    expect(calls.drop.mock.calls.length).toBe(before)
    await fireAndSettle(button('dispatch.committee.delete')!)
    expect(calls.drop).toHaveBeenLastCalledWith('甲', true)
    expect(screen.getByRole('heading', { name: t('dispatch.list.new') })).toBeTruthy()
  })

  it('批准前确认那一页也看得到', async () => {
    cleanup(); openCase('甲')
    render(<Committee bridge={{ checkName: async () => 'ok' } as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
      snapshot={{ home: '/项目', cases: [{ ...ready, research: done }], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} t={t} now={at} />)
    await fireAndSettle(button('dispatch.committee.approve')!)
    expect(screen.getByText(t('dispatch.committee.confirm.title'))).toBeTruthy()
    expect(screen.getByRole('heading', { name: t('dispatch.committee.research.found') })).toBeTruthy()
  })

  it('资料长的先收着，点开看全文；键盘走到看不见的来源也会展开', async () => {
    const height = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) { return this.hasAttribute('data-fold') && this.textContent!.includes('旧书调查') ? 400 : 0 })
    try {
      put({ ...meeting, research: done })
      const box = () => screen.getByRole('link', { name: '旧书调查' }).closest('[id]')!
      expect(box().hasAttribute('data-fold')).toBe(true)
      fireEvent.click(button('dispatch.decisions.unfold')!)
      expect([box().hasAttribute('data-fold'), button('dispatch.decisions.fold') !== null]).toEqual([false, true])
      fireEvent.click(button('dispatch.decisions.fold')!)
      const link = screen.getByRole('link', { name: '旧书调查' }), seen = vi.fn()
      link.scrollIntoView = seen
      link.focus(); fireEvent.scroll(box())
      expect(box().hasAttribute('data-fold')).toBe(false)
      expect(seen).toHaveBeenCalled()
      // 停在底部淡出的地方不会滚动，用键盘走到也要展开。
      fireEvent.click(button('dispatch.decisions.fold')!)
      const again = screen.getByRole('link', { name: '旧书调查' }); again.scrollIntoView = seen
      again.focus(); fireEvent.keyUp(again, { key: 'Tab' })
      expect(box().hasAttribute('data-fold')).toBe(false)
    } finally { height.mockRestore() }
  })

  it.each<[ResearchWhy, RegExp]>([['permission', /隐私与安全性 → 辅助功能.*Gemini 提问助手/u], ['helper', /这次没有查成.*Gemini 客户端是不是都开着/u], ['busy', /正忙/u], ['timeout', /等了太久/u], ['stopped', /没等它查完/u], ['other', /没有拿到能用的结果/u]])('没查成写明原因，说明不影响评估（%s）', (why, says) => {
    const page = put({ ...meeting, research: { ...draft, state: 'failed', at, why } })
    expect(screen.getByText(t('dispatch.committee.research.failed'))).toBeTruthy()
    expect(page.container.textContent).toMatch(says)
  })

  it('跳过的不写查资料这一段', () => {
    put({ ...meeting, research: { ...draft, state: 'skipped' } })
    expect(screen.queryByText(t('dispatch.committee.research.found'))).toBeNull()
  })
})

describe('交给 Claude', () => {
  const approved = { at, name: '资料册', dir: '/项目/资料册' }, model = (id: string) => ({ id, name: id, efforts: ['high'] })
  const started = (more: Partial<NonNullable<CommitteeCase['approved']>> = {}, rest: Partial<CommitteeCase> = {}): CommitteeCase => ({ ...ready, stage: 'started', build: { done: 3 }, approved: { ...approved, ...more }, ...rest })
  const bridge = { handoff: vi.fn(async (): Promise<string> => 'opened'), openFolder: vi.fn(async () => true), back: vi.fn(async () => true), setProjectBot: vi.fn(async (): Promise<string> => 'ok'), approve: vi.fn(async () => true), told: vi.fn(async () => true), checkName: vi.fn(async () => 'taken') }
  const button = (key: Parameters<WorkbenchText>[0]) => screen.queryByRole('button', { name: t(key) }) as HTMLButtonElement | null
  const page = (item: CommitteeCase) => <Committee bridge={bridge as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
    snapshot={{ home: '/项目', cases: [item], waiting: [], members: [], busy: false, models: { claude: [model('opus'), model('sonnet')], codex: [], antigravity: [] } }} t={t} now={at} />
  const put = (item: CommitteeCase) => { cleanup(); openCase(item.id); return render(page(item)) }
  const writeText = vi.fn(async () => {})
  beforeEach(() => { for (const call of Object.values(bridge)) call.mockClear(); writeText.mockClear(); vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } })) })
  afterEach(() => { vi.unstubAllGlobals() })

  it.each([
    ['ready', {}, 'go', 'toHand', 'rowStarted'], ['sent', { handoff: { openedAt: at + 1 } }, 'again', 'sent', 'rowSent'], ['taken', { handoff: { openedAt: at + 1, session: '会话' } }, 'open', 'taken', 'rowTaken'],
  ] as const)('三种交接情况各写各的，主按钮都去 Claude（%s）', async (state, more, go, tag, line) => {
    const item = started(more)
    put(item)
    expect(document.querySelector('[aria-current="step"]')!.textContent).toBe(t('dispatch.committee.step.handoff'))
    expect(screen.getByText(t(`dispatch.committee.handoff.${state}Note`))).toBeTruthy()
    expect(screen.getByText(t(`dispatch.committee.stage.${tag}`))).toBeTruthy()
    expect(lineOf(item)).toBe(t(`dispatch.committee.${line}`))
    await fireAndSettle(button(`dispatch.committee.handoff.${go}`)!)
    expect(bridge.handoff).toHaveBeenLastCalledWith('甲')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  const steps = (...states: ProjectStage['state'][]): ProjectStage[] => states.map((state, i) => ({ n: i + 1, title: ['能搜到', '能下单', '能发货'][i]!, state }))
  const day = (ago: number) => { const date = new Date(Date.now() - ago * 86_400_000); return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-') }
  const going = (progress: Partial<ProjectProgress>, more: Partial<NonNullable<CommitteeCase['approved']>> = {}) => started({ handoff: { openedAt: at + 1, session: '会话' }, ...more }, { progress: { stages: steps('已验收', '进行中', '未开始'), waits: [], left: [], ...progress } })
  const text = () => document.querySelector('[data-committee]')!.textContent!

  it.each([
    [{}, '第 2 阶段，共 3 个', '已接手'], [{ stages: steps('已验收', '等验收', '未开始'), quiet: 3 }, '第 2 阶段做完了，等你验收', '在等你'],
    [{ waits: [{ text: '登录' }] }, '第 2 阶段，在等你', '在等你'], [{ waits: [{ text: '登录', since: day(2) }, { text: '选色' }] }, '等你 2 天了', '在等你'], [{ stages: steps('已验收', '未开始') }, '第 2 阶段还没开始', '已接手'],
    [{ stages: steps('未开始', '未开始') }, 'Claude 已接手，第 1 阶段还没开始', '已接手'], [{ stages: steps('进行中', '等验收') }, '第 2 阶段做完了，等你验收', '在等你'],
    [{ stages: steps('已验收', '已验收') }, '2 个阶段都验收了', '已接手'], [{ stages: steps('已验收'), left: [{ text: '补说明' }] }, '都验收了，还有 1 件没了结', '已接手'],
    [{ stages: [], raw: '原文' }, 'Claude 已接手', '已接手'], [{ stages: [], raw: '原文', waits: [{ text: '登录' }] }, '在等你', '在等你'],
  ] as const)('清单和标签按进度文档写（%#）', (progress, line, tag) => {
    const item = going(progress as Partial<ProjectProgress>)
    put(item)
    expect(lineOf(item)).toBe(line)
    expect(screen.getByText(tag, { selector: '[data-s]' })).toBeTruthy()
  })

  it('页面顶上是项目自己的阶段；没有在等他、没有没了结的，那两段都不出现', () => {
    put(going({}))
    expect(screen.getAllByRole('status')[0]!.textContent).toContain('第 2 阶段，共 3 个')
    const list = within(screen.getByRole('list', { name: t('dispatch.committee.go.label') })).getAllByRole('listitem')
    expect(list.map(item => [item.textContent, item.dataset.state, item.getAttribute('aria-current')])).toEqual([['能搜到', 'done', null], ['能下单', 'doing', 'step'], ['能发货', 'todo', null]])
    expect(text()).not.toMatch(/等你|没了结的|整理成下面的格式/u)
    expect(button('dispatch.committee.handoff.open')).not.toBeNull()
    // 文件夹没了、退回去改的，不再说做到哪里。
    put({ ...going({}), folderGone: true })
    expect(text()).toContain(t('dispatch.committee.handoff.gone'))
    expect(lineOf({ ...going({}), folderGone: true })).toBe(t('dispatch.committee.handoff.gone'))
  })

  const waitBox = () => screen.getAllByRole('status')[1]!.closest('section')!
  it('在等他的写在最上面：等验收带几条验证了，要他动手的写清哪件、等了几天', () => {
    put(going({ stages: [steps('已验收')[0]!, { n: 2, title: '能下单', state: '等验收', done: day(3), checks: { passed: 5, open: 2, dropped: 0 } }], waits: [{ text: '选颜色', since: day(1) }] }))
    expect(waitBox().textContent!.replace(/从[^，]+等到现在/gu, '从那天等到现在')).toBe('第 2 阶段做完了，等你验收从那天等到现在，3 天了。7 条验收标准，5 条已验证，2 条没验证。' + t('dispatch.committee.go.checkNote') + t('dispatch.committee.go.also') + '选颜色从那天等到现在，1 天了。' + t('dispatch.committee.go.ok') + t('dispatch.committee.go.awaitNote'))
    // 两个阶段都做完了的，另一个也写出来。
    put(going({ stages: steps('等验收', '等验收') }))
    expect(waitBox().textContent).toContain(t('dispatch.committee.go.also') + t('dispatch.committee.go.check', { n: 2 }))
    put(going({ waits: [{ text: '登录后台', since: day(2) }] }))
    expect(waitBox().textContent).toMatch(/^在等你：登录后台从.+等到现在，2 天了。办好一件/u)
    put(going({ waits: [{ text: '登录后台' }, { text: '选颜色', since: day(0) }] }))
    expect(within(waitBox()).getAllByRole('listitem').map(item => item.firstElementChild!.textContent)).toEqual(['登录后台', '选颜色'])
    expect(waitBox().textContent).toContain('有 2 件事在等你')
  })

  const okButton = (text: string) => screen.getByRole<HTMLButtonElement>('button', { name: t('dispatch.committee.go.okLabel', { text }) })
  const press = (text: string) => settling(async () => { fireEvent.click(okButton(text)) })
  it('「办好了」：复制好要回的话才打开 Claude 的会话，中间不能再点；写明是哪个项目', async () => {
    const two = going({ waits: [{ text: '登录后台' }, { text: '选颜色', since: '2026-01-31' }] }), name = two.approved!.name, item = '2026-01-31 起：选颜色'
    put(two)
    const copying = Promise.withResolvers<void>()
    writeText.mockImplementationOnce((() => copying.promise) as never)
    bridge.handoff.mockResolvedValueOnce('existing')
    await press(item)
    expect(writeText).toHaveBeenLastCalledWith(doneText(name, item))
    expect(doneText(name, item)).toContain(`「${name}」`)
    expect(bridge.handoff).not.toHaveBeenCalled()
    expect(okButton('登录后台').disabled).toBe(true)
    await settling(async () => copying.resolve())
    expect(bridge.handoff).toHaveBeenCalledExactlyOnceWith(two.id, item)
    expect(waitBox().textContent).toContain(t('dispatch.committee.go.okCopied', { name }))
    bridge.handoff.mockResolvedValueOnce('opened')
    await press('登录后台')
    expect(waitBox().textContent).toContain(t('dispatch.committee.go.okOpened', { name }))
    bridge.handoff.mockResolvedValueOnce('tab')
    await press('登录后台')
    expect(waitBox().textContent).toContain(t('dispatch.committee.go.okTab', { name }))
    bridge.handoff.mockResolvedValueOnce('failed')
    await press('登录后台')
    expect(waitBox().textContent).toContain(t('dispatch.committee.go.awaitNote'))
    expect(screen.getByRole('alert').textContent).toContain(t('dispatch.committee.handoff.failed'))
  })

  it('「办好了」没复制成就不打开 Claude；等验收的要先看结果，不给这个按钮', async () => {
    writeText.mockRejectedValueOnce(new Error('不让复制'))
    put(going({ waits: [{ text: '登录后台' }] }))
    await press('登录后台')
    expect(waitBox().textContent).toContain(t('dispatch.committee.go.okFailed'))
    expect(bridge.handoff).not.toHaveBeenCalled()
    put(going({ stages: steps('等验收', '等验收'), waits: [{ text: '选颜色' }] }))
    expect(within(waitBox()).getAllByRole('button').map(one => one.getAttribute('aria-label'))).toEqual([t('dispatch.committee.go.okLabel', { text: '选颜色' })])
  })

  it('刷新后在等他的事变了，键盘焦点不会落到另一件的「办好了」上', () => {
    const waits = (...texts: string[]) => page(going({ waits: texts.map(text => ({ text })) })), view = put(going({ waits: ['选颜色', '登录后台', '付款'].map(text => ({ text })) }))
    okButton('登录后台').focus()
    view.rerender(waits('登录后台', '付款'))
    expect(document.activeElement).toBe(okButton('登录后台'))
    view.rerender(waits('付款', '寄样品'))
    expect(document.activeElement).toBe(document.body)
    view.rerender(waits('付款'))
    okButton('付款').focus()
    view.rerender(waits('寄样品'))
    expect(document.activeElement).toBe(document.body)
  })

  it('没了结的逐件列出：哪个阶段留下的、打算什么时候补', () => {
    put(going({ left: [{ text: '手机上没试过', from: 1, plan: '第 2 阶段一起试' }, { text: '等回信' }] }))
    const list = within(screen.getByRole('heading', { name: '还没了结的 2 件事' }).parentElement!).getAllByRole('listitem')
    expect(list.map(item => item.textContent)).toEqual(['手机上没试过第 1 阶段留下的第 2 阶段一起试', '等回信'])
  })

  it('旧格式的给一段话去补；认不出阶段的再给原文，不猜', async () => {
    put(started({ handoff: { openedAt: at + 1, session: '会话' } }, { progress: { stages: steps('进行中') } }))
    expect(text()).toContain('进度文档里还没有「在等用户」和「还没了结」')
    expect(document.querySelector('blockquote')!.textContent).toBe(formatText)
    await fireAndSettle(button('dispatch.committee.handoff.copyUpdated')!)
    expect(writeText).toHaveBeenLastCalledWith(formatText)
    expect(screen.getByText(t('dispatch.committee.handoff.copied'))).toBeTruthy()
    expect(bridge.told).not.toHaveBeenCalled()
    put(started({ handoff: { openedAt: at + 1, session: '会话' } }, { progress: { stages: [], raw: '自己写的进度' } }))
    for (const words of [t('dispatch.committee.handoff.taken'), t('dispatch.committee.go.unread'), '自己写的进度']) expect(text()).toContain(words)
    // 只缺一栏的，只说缺的那一栏；没有这份文档的，也给这段话。
    put(going({ left: [{ text: '补说明' }], waits: undefined } as never))
    expect(text()).toContain('进度文档里还没有「在等用户」把下面')
    put(started({ handoff: { openedAt: at + 1, session: '会话' } }, { progress: { stages: [] } }))
    expect([text().includes(t('dispatch.committee.go.none')), text().includes(t('dispatch.committee.go.raw')), document.querySelector('blockquote')!.textContent]).toEqual([true, false, formatText])
    // 立项书刚改过、要先告诉 Claude 的，一次只给一段话；那段复制走以后，这段就出来。
    const handoff = { openedAt: at + 1, session: '会话' }, raw = { progress: { stages: [], raw: '自己写的进度' } }
    const view = put(started({ docsAt: at + 5, handoff }, raw))
    expect(document.querySelectorAll('blockquote')).toHaveLength(1)
    expect(text()).not.toMatch(/没认出|自己写的进度/u)
    await fireAndSettle(button('dispatch.committee.handoff.copyUpdated')!)
    view.rerender(page(started({ docsAt: at + 5, handoff: { ...handoff, toldAt: at + 6 } }, raw)))
    for (const words of [t('dispatch.committee.go.unread'), '自己写的进度']) expect(text()).toContain(words)
  })

  it('草稿还没发出去的，进度文档没动过就仍按等着发送算', () => {
    const item = going({ stages: steps('未开始', '未开始') }, { handoff: { openedAt: at + 1 } })
    put(item)
    expect(lineOf(item)).toBe(t('dispatch.committee.rowSent'))
    expect(text()).toContain(t('dispatch.committee.handoff.sentNote'))
    // 没认出会话，文档却动过：标签、标题、按钮都按接手了算。
    for (const progress of [{ stages: steps('已验收', '进行中') }, { stages: steps('未开始'), waits: [{ text: '注册账号' }] }, { stages: [], raw: '自己写的进度' }]) {
      put(going(progress, { handoff: { openedAt: at + 1 } }))
      expect(text()).not.toContain(t('dispatch.committee.stage.sent'))
      expect(button('dispatch.committee.handoff.open')).not.toBeNull()
    }
  })

  it('打不开 Claude：给出开场白，能复制，也能打开文件夹', async () => {
    bridge.handoff.mockResolvedValueOnce('failed')
    put(started())
    expect(button('dispatch.committee.handoff.copy')).toBeNull()
    await fireAndSettle(button('dispatch.committee.handoff.go')!)
    expect(screen.getByRole('alert').textContent).toContain(t('dispatch.committee.handoff.failed'))
    expect(screen.getByText(openingText({ name: '资料册' }))).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.handoff.copy')!)
    expect(writeText).toHaveBeenLastCalledWith(openingText({ name: '资料册' }))
    expect(screen.getByText(t('dispatch.committee.handoff.copied'))).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.handoff.folder')!)
    expect(bridge.openFolder).toHaveBeenLastCalledWith('甲')
    // 会话已经有了的，不让他再发一遍开场白。
    bridge.handoff.mockRejectedValueOnce(new Error('没打开'))
    put(started({ handoff: { openedAt: at + 1, session: '会话' } }))
    await fireAndSettle(button('dispatch.committee.handoff.open')!)
    expect(screen.getByRole('alert').textContent).toContain(t('dispatch.committee.handoff.failedTaken'))
    expect(button('dispatch.committee.handoff.copy')).toBeNull()
  })

  it('文件夹打不开时写明', async () => {
    bridge.openFolder.mockResolvedValueOnce(false)
    put(started())
    await fireAndSettle(button('dispatch.committee.handoff.folder')!)
    expect(screen.getByRole('alert').textContent).toBe(t('dispatch.committee.handoff.folderFailed'))
  })

  it('接手以后重新批准过：提醒把更新告诉 Claude，复制的是更新那一段；复制过就不再提醒', async () => {
    const handoff = { openedAt: at + 1, session: '会话' }
    put(started({ docsAt: at + 5, handoff }))
    expect(screen.getByText(openingText({ name: '资料册' }, true))).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.handoff.copyUpdated')!)
    expect(writeText).toHaveBeenLastCalledWith(openingText({ name: '资料册' }, true))
    expect(screen.getByText(t('dispatch.committee.handoff.copied'))).toBeTruthy()
    expect(bridge.told).toHaveBeenLastCalledWith('甲')
    put(started({ docsAt: at + 5, handoff: { ...handoff, toldAt: at + 6 } }))
    expect(button('dispatch.committee.handoff.copyUpdated')).toBeNull()
  })

  it('写了哪几份文档：查过资料的多一份；他自己改过、没覆盖的写明是哪几份', () => {
    put(started())
    expect(screen.getByText(handoffFiles.product)).toBeTruthy()
    expect([screen.queryByText(handoffFiles.research), screen.queryByRole('note')]).toEqual([null, null])
    put(started({ kept: [handoffFiles.product, handoffFiles.staff] }, { research: { question: '有哪些做法？', deep: false, state: 'done', text: '结论', at } }))
    expect(screen.getByText(handoffFiles.research)).toBeTruthy()
    expect(screen.getByRole('note').textContent).toContain(`「${handoffFiles.product}」、「${handoffFiles.staff}」`)
    put(started({ kept: ['AGENTS.md'], release: 'ask' }))
    expect(screen.getAllByRole('note')[1]!.textContent).toContain(releaseLine('ask'))
  })

  it.each([['ok', 'dispatch.roleSaved'], ['edited', 'dispatch.projectRoles.edited'], ['failed', 'dispatch.projectRoles.failed']] as const)('换岗位：三种结果各有提示（%s）', async (result, says) => {
    bridge.setProjectBot.mockResolvedValueOnce(result)
    put(started({ handoff: { openedAt: at - 1000, session: '会话' }, at: at - 2000 }))
    const select = screen.getByRole('combobox', { name: t('dispatch.roleModelLabel', { role: '总负责' }) }) as HTMLSelectElement
    await settling(async () => { fireEvent.change(select, { target: { value: 'sonnet' } }) })
    expect(bridge.setProjectBot).toHaveBeenLastCalledWith('甲', 'lead', { agent: 'claude', model: 'sonnet', effort: 'high' })
    expect(screen.getByText(t(says, { role: '总负责' }))).toBeTruthy()
    // 没换成的退回原来的。
    expect(select.value).toBe(result === 'ok' ? 'sonnet' : 'opus')
  })

  it('回去改立项书：文件夹还在，写明重新批准会更新文档；名字不能再改，也不查重名', async () => {
    put(started())
    await fireAndSettle(button('dispatch.committee.handoff.back')!)
    expect(bridge.back).toHaveBeenLastCalledWith('甲')
    put({ ...started(), stage: 'ready' })
    expect(screen.getByText(t('dispatch.committee.reopened'))).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.approve')!)
    const name = screen.getByRole('textbox', { name: t('dispatch.committee.confirm.name') }) as HTMLInputElement
    expect([name.value, name.readOnly]).toEqual(['资料册', true])
    expect(screen.getByText(t('dispatch.committee.confirm.again'))).toBeTruthy()
    await fireAndSettle(button('dispatch.committee.approve')!)
    expect(bridge.approve).toHaveBeenLastCalledWith('甲', '资料册', '/项目', 'ask')
    expect(bridge.checkName).not.toHaveBeenCalled()
  })
})

describe('先试现成的办法', () => {
  const day = 86_400_000, trial = { tool: '网站自带的翻译加通知', steps: ['打开通知'], look: ['是否一分钟内收到'], enough: '三天都及时收到', days: 3, cost: 0 }
  const offered: CommitteeCase = { ...ready, proposal: { ...ready.proposal!, trial } }
  const bridge = { tryFirst: vi.fn(async () => true), approve: vi.fn(async () => true), checkName: vi.fn(async () => 'ok') }
  const put = (item: CommitteeCase) => { cleanup(); openCase('甲'); return render(<Committee bridge={bridge as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
    snapshot={{ home: '/项目', cases: [item], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} t={t} now={at} />) }
  const button = (key: Parameters<typeof t>[0], values = {}) => screen.queryByRole('button', { name: t(key, values) })

  it('有现成办法的先给试用，也能直接批准；没有的照旧', () => {
    put(offered)
    expect(screen.getByText(trial.tool)).toBeTruthy()
    fireEvent.click(button('dispatch.committee.trial.go.start', { n: 3 })!)
    expect(bridge.tryFirst).toHaveBeenLastCalledWith('甲', 'start')
    expect(button('dispatch.committee.approve')).toBeTruthy()
    put(ready)
    expect(button('dispatch.committee.trial.go.start', { n: 3 })).toBeNull()
  })

  it.each([['on', { at, until: at + day }, ['enough', 'short'], ['more', 'reopen']], ['due', { at: at - day, until: at }, ['enough', 'short', 'more'], ['reopen']],
    ['enough', { at, until: at + day, enough: true }, ['reopen'], ['enough', 'short', 'more']]] as const)('试用的几种情形各有各的按钮（%s）', (state, trying, has, no) => {
    put({ ...offered, stage: 'shelved', trying })
    expect(screen.getByText(t(`dispatch.committee.trial.tag.${state}`))).toBeTruthy()
    for (const key of has) expect(button(`dispatch.committee.trial.go.${key}`), key).toBeTruthy()
    for (const key of no) expect(button(`dispatch.committee.trial.go.${key}`), key).toBeNull()
    expect(button('dispatch.committee.approve')).toBeNull()
  })

  it('批准时默认审过就上线，改选的随批准一起交', async () => {
    put(ready)
    await fireAndSettle(button('dispatch.committee.approve')!)
    expect((screen.getByRole('radio', { name: new RegExp(t('dispatch.committee.release.auto'), 'u') }) as HTMLInputElement).checked).toBe(true)
    fireEvent.click(screen.getByRole('radio', { name: new RegExp(t('dispatch.committee.release.local'), 'u') }))
    // 回立项书看一眼再回来，选过的还在。
    fireEvent.click(button('dispatch.committee.confirm.back')!)
    await fireAndSettle(button('dispatch.committee.approve')!)
    await fireAndSettle(button('dispatch.committee.approve')!)
    expect(bridge.approve).toHaveBeenLastCalledWith('甲', '资料整理', '/项目', 'local')
  })
})

it('分歧写明是默认的还是他选的：他选的恰好也是推荐的，照样写「你选的」；点一下默认的那个也算他选', async () => {
  const pick = vi.fn(async (..._: unknown[]) => true)
  const options = [{ id: 'a', title: '本机', by: ['codex' as const], effect: '不联网', days: 0, wait: 0, cost: 0, recommended: true as const }, { id: 'b', title: '网盘', by: ['claude' as const], effect: '手机能看', days: 1, wait: 0, cost: 0 }]
  const item = { ...ready, proposal: { ...ready.proposal!, disputes: [{ id: '存', question: '放哪？', step: 1, options }] }, picks: { 存: 'a' }, chosen: [] as string[] }
  const page = (chosen: string[]) => <Committee bridge={{ ...calls, pick } as unknown as CommitteeBridge} voice={{ onHearing: () => () => {} } as unknown as DispatchBridge}
    snapshot={{ home: '/项目', cases: [{ ...item, chosen }], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }} t={t} now={at} />
  openCase('甲')
  const view = render(page([]))
  expect(screen.getByText(t('dispatch.committee.byDefault'))).toBeTruthy()
  await fireAndSettle(screen.getByRole('radio', { name: /本机/u }))
  expect(pick.mock.calls).toEqual([['甲', '存', 'a']])
  view.rerender(page(['存']))
  expect(screen.queryByText(t('dispatch.committee.byDefault'))).toBeNull()
  expect(screen.getByText(t('dispatch.committee.chosen'))).toBeTruthy()
  await fireAndSettle(screen.getByRole('radio', { name: /本机/u }))
  expect(pick).toHaveBeenCalledTimes(1)
})
