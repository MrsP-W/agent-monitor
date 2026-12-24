// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { Bots, DispatchCommittee, openCase } from '../../src/renderer/workbench/DispatchCommittee.tsx'
import { DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { charterPrefix, buildProblems, type CommitteeBridge, type CommitteeCase } from '../../src/shared/committee.ts'
import { contextLimits, type DispatchBridge } from '../../src/shared/dispatch.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))

afterEach(() => { cleanup(); resetDispatchMemory() })

it('从调度打开立项书，确认名称后即使只收到完成快照也会自动进入新群', async () => {
  const at = Date.now(), name = '资料册', home = '/项目', dir = home + '/' + name, key = 'dir:' + dir
  let item: CommitteeCase = {
    id: '立项', at, idea: '整理资料', stage: 'ready', questions: [], answers: [], seats: [], merger: 'claude', picks: {},
    proposal: {
      version: 1, title: '资料整理', verdict: 'do', reason: '便于查找。', days: { smooth: 3, steady: 5 }, cost: 0,
      goal: '可检索', done: [{ text: '能找到资料' }], deliver: ['说明书'], disputes: [], skip: [], risk: '延期', risks: [],
      bots: [{ kind: 'lead', name: '总负责', duty: '组织验收', agent: 'claude', model: 'opus', effort: 'default', write: true }],
      milestones: [{ id: '一', title: '查看样稿', day: 1, see: '页面', pass: ['页面显示示例资料', '点击标题能打开详情'] },
        { id: '二', title: '交付', day: 3, see: '成品', pass: ['重新打开后能看到已保存的资料'] }], spares: [], changes: [], absent: [], opinions: [],
    },
  }
  let changed: () => void
  const checkName = vi.fn(async () => 'ok')
  const approve = vi.fn(async () => {
    item = { ...item, stage: 'started', build: { done: 5 }, approved: { name, at, dir, key, step: 0 } }
    changed()
    return true
  })
  const setProjectBot = vi.fn<NonNullable<CommitteeBridge['setProjectBot']>>(async (_id, _kind, choice) => {
    item = { ...item, approved: { ...item.approved!, bots: [{ ...item.proposal!.bots[0]!, ...choice }] } }
    changed()
    return true
  })
  const bridge = {
    committee: {
      setProjectBot,
      onChange(listener: () => void) { changed = listener; return () => {} },
      read: async () => ({ home, cases: [item], waiting: [], members: [], models: {
        claude: ['opus', 'fable'].map(id => ({ id, name: id, efforts: ['default', 'low', 'medium', 'high', 'xhigh', 'max'] })), codex: [], antigravity: [],
      } }),
      checkName, approve,
    },
    groups: async () => ({ at, groups: item.approved ? [{ key, name, dir, busy: false, waiting: false }] : [] }),
    board: async () => ({ at, items: [] }), roles: async () => null, rules: async () => [],
    chat: vi.fn(async () => ({ key, messages: [{ id: charterPrefix + item.id, at, from: 'claude', kind: 'note', text: '岗位分工\n- 总负责' }], runs: [], tasks: [], outside: [] })),
    onHearing: () => () => {},
  }
  render(<DispatchPage bridge={bridge as unknown as DispatchBridge} initial={{ at, groups: [] }} t={t} />)
  fireEvent.click(await screen.findByText('项目成立委员会'))
  fireEvent.click(await screen.findByText('资料整理'))
  const criteria = () => screen.getAllByText('验收标准').map(label =>
    [...label.nextElementSibling!.children].map(li => li.textContent))
  expect(criteria()).toEqual(item.proposal!.milestones.map(stage => stage.pass))
  fireEvent.click(screen.getByText('批准并开工'))
  expect(approve).not.toHaveBeenCalled()
  fireEvent.change(screen.getByLabelText('项目名称'), { target: { value: name } })
  expect(screen.getByText(dir)).toBeTruthy()
  fireEvent.click(screen.getByText('批准并开工'))
  expect(await screen.findByText('第 1 阶段，共 2 阶段：查看样稿')).toBeTruthy()
  expect(checkName).toHaveBeenLastCalledWith(name, '立项')
  expect(approve).toHaveBeenCalledWith('立项', name, home)
  expect(bridge.chat).toHaveBeenCalledWith(key)
  const charter = (await screen.findByText('已写入岗位分工和本期不做的事项')).closest('details')!
  expect(charter.open).toBe(false)
  expect(charter.textContent).toContain('岗位分工\n- 总负责')
  fireEvent.click(screen.getByRole('button', { name: '岗位分工' }))
  const limits = screen.getByLabelText('总负责的上下文上限') as HTMLSelectElement
  expect([...limits.options].map(option => Number(option.value))).toEqual([...contextLimits])
  expect(limits.value).toBe('150000')
  const efforts = screen.getByLabelText(t('dispatch.roleEffortLabel', { role: '总负责' })) as HTMLSelectElement
  expect([...efforts.options].map(option => option.textContent)).toEqual(['跟 Claude 的设置走', '浅', '中', '深', '很深', '极深'])
  fireEvent.change(screen.getByLabelText('总负责用的模型'), { target: { value: 'fable' } })
  fireEvent.change(limits, { target: { value: '200000' } })
  expect(setProjectBot).toHaveBeenLastCalledWith(item.id, 'lead', { agent: 'claude', model: 'fable', effort: 'default', context: 200000 })
  expect(await screen.findByText(t('dispatch.roleSaved'))).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '回到群聊' }))
  fireEvent.click(screen.getByText('查看立项书'))
  expect(screen.getByText('批准时的岗位分工')).toBeTruthy()
  expect(screen.getByText(/Claude Code · opus/u)).toBeTruthy()
  expect(screen.queryByText('批准并开工')).toBeNull()
  expect(screen.getByText('能找到资料')).toBeTruthy()
  expect(criteria()).toEqual(item.proposal!.milestones.map(stage => stage.pass))
})

it.each(buildProblems)('创建中断时在步骤提示下说明原因和处理办法，仍可继续创建（%s）', async broken => {
  const at = Date.now(), id = '测试', back = vi.fn(async () => true), resume = vi.fn(async () => true)
  const item: CommitteeCase = {
    id, at, idea: '整理资料', stage: 'building', questions: [], answers: [], seats: [], merger: 'claude', picks: {},
    approved: { at, dir: '/项目/资料册', name: '资料册', step: 0 }, build: { done: 1, broken },
  }
  openCase(id)
  render(<DispatchCommittee bridge={{ resume, back } as unknown as CommitteeBridge} voice={{} as DispatchBridge}
    snapshot={{ home: '/项目', cases: [item], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }}
    t={t} now={at} hasGroup={() => false} onBack={vi.fn()} onOpenGroup={vi.fn()} />)
  expect(screen.getByRole('status').textContent).toBe('创建「资料册」已中断')
  const alert = screen.getByRole('alert')
  expect(alert.children[0]!.textContent).toBe('第 2 步中断，前 1 步已完成，无需重做。')
  expect(alert.children[1]!.textContent).toContain({
    identity: '提交姓名和邮箱', occupied: '同名文件夹', quit: '应用已退出', claude: 'Claude Code', other: '错误记录',
  }[broken])
  expect(alert.textContent).toContain('已创建的文件和聊天记录会保留')
  // 换过名字的，用之前哪个名字都接得回，不能再说只有原名才行。
  expect(alert.textContent).toContain('不管断在哪一步，用原来的名字重新批准都会接回原来的文件夹，接着创建；中间换过名字的，用之前哪个名字都行')
  expect(alert.textContent).not.toContain('登记后中断')
  fireEvent.click(screen.getByRole('button', { name: broken === 'quit' ? '返回立项书' : '继续创建' }))
  if (broken === 'quit') {
    expect(back).toHaveBeenCalledWith(id)
    return
  }
  expect(resume).toHaveBeenCalledWith(id)
})

const home = (bridge: object, voice = {}) => <DispatchCommittee bridge={bridge as CommitteeBridge} voice={voice as DispatchBridge}
  snapshot={{ home: '/项目', cases: [], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }}
  t={t} now={0} hasGroup={() => false} onBack={vi.fn()} onOpenGroup={vi.fn()} />
const idea = () => screen.getByLabelText<HTMLTextAreaElement>(t('dispatch.committee.idea'))
const begin = () => screen.getByRole<HTMLButtonElement>('button', { name: new RegExp(t('dispatch.committee.begin'), 'u') })

it('附件传到一半换页再回来，传完后回来的这一页也能提交；没传成的说明原因', async () => {
  const waiting: ((saved: unknown) => void)[] = []
  const bridge = { attach: () => new Promise(resolve => waiting.push(resolve)), begin: vi.fn(async () => 'x') }
  const first = render(home(bridge))
  fireEvent.change(idea(), { target: { value: '整理资料' } })
  fireEvent.change(first.container.querySelector('input[type=file]')!, { target: { files: [new File(['a'], '甲.txt'), new File(['b'], '乙.txt')] } })
  first.unmount()
  render(home(bridge))
  expect(begin().disabled).toBe(true)
  waiting[0]!({ id: '1', name: '甲.txt', kind: 'file', size: 1 })
  waiting[1]!('failed')
  await waitFor(() => expect(begin().disabled).toBe(false))
  expect(screen.queryByText('乙.txt')).toBeNull()
  expect(screen.getByRole('alert').textContent).toContain('乙.txt')
  fireEvent.click(begin())
  expect(bridge.begin).toHaveBeenCalledWith('整理资料', ['1'])
})

it('提交到一半换页再回来，不能再交一遍，收下后输入框清空', async () => {
  let done!: (id: string) => void
  const bridge = { begin: vi.fn(() => new Promise<string>(resolve => { done = resolve })) }
  const first = render(home(bridge))
  fireEvent.change(idea(), { target: { value: '整理资料' } })
  fireEvent.click(begin())
  first.unmount()
  render(home(bridge))
  expect([begin().disabled, idea().readOnly]).toEqual([true, true])
  done('x')
  await waitFor(() => expect([idea().value, idea().readOnly]).toEqual(['', false]))
  expect(bridge.begin).toHaveBeenCalledTimes(1)
})

it('说话还没收尾就换页再回来，收完之前不能改字和提交，最后那段不盖掉新写的', async () => {
  let stopped!: (heard: { text: string }) => void
  const voice = { onHearing: () => () => {}, listen: async () => 'ok', stopListening: () => new Promise(resolve => { stopped = resolve }) }
  const bridge = { begin: vi.fn(async () => 'x') }
  const first = render(home(bridge, voice))
  fireEvent.change(idea(), { target: { value: '原稿' } })
  fireEvent.click(screen.getByLabelText(t('dispatch.mic.start')))
  await screen.findByLabelText(t('dispatch.mic.stop'))
  first.unmount()
  render(home(bridge, voice))
  expect([begin().disabled, idea().readOnly]).toEqual([true, true])
  stopped({ text: '最终语音' })
  await waitFor(() => expect([idea().value, idea().readOnly, begin().disabled]).toEqual(['原稿最终语音', false, false]))
})

it('岗位用的助手关掉后，写明是哪一家，点批准带到那个岗位，不进确认', () => {
  const at = Date.now(), bot = { duty: '核对', effort: '', write: true }
  const item = { id: '关', at, idea: '整理', stage: 'ready', questions: [], answers: [], seats: [], merger: 'claude', picks: {},
    proposal: { version: 1, title: '资料', verdict: 'do', reason: '便于查找。', days: { smooth: 3, steady: 5 }, cost: 0, goal: '可检索', done: [], deliver: [], disputes: [], skip: [], risk: '延期', risks: [],
      bots: [{ ...bot, kind: 'lead', name: '总负责', agent: 'claude', model: 'opus' }, { ...bot, kind: 'backend', name: '功能开发', agent: 'codex', model: 'alpha' }],
      milestones: [{ id: '一', title: '样稿', day: 1, see: '页面', pass: ['能打开'] }], spares: [], changes: [], absent: [], opinions: [] } } as unknown as CommitteeCase
  Element.prototype.scrollIntoView = vi.fn()
  openCase('关')
  const page = (off: boolean) => <DispatchCommittee bridge={{ checkName: async () => 'ok' } as unknown as CommitteeBridge} voice={{} as DispatchBridge}
    snapshot={{ home: '/项目', cases: [item], waiting: [], busy: false, members: [{ agent: 'codex', model: '甲模型', ...(off && { off }) }], models: { claude: [{ id: 'opus', name: 'Opus', efforts: [] }], codex: off ? [] : [{ id: 'alpha', name: '甲模型', efforts: [] }], antigravity: [] } }}
    t={t} now={at} hasGroup={() => false} onBack={vi.fn()} onOpenGroup={vi.fn()} />
  const { rerender } = render(page(false))
  fireEvent.click(screen.getByText('批准并开工'))
  expect(screen.getByLabelText('项目名称')).toBeTruthy()
  // 停在确认这一步时关掉，退回立项书。
  rerender(page(true))
  expect(screen.queryByLabelText('项目名称')).toBeNull()
  expect(screen.getByRole('alert').textContent).toBe('Codex 已在设置中关闭。请更换模型，或移除这个岗位。')
  const select = screen.getByLabelText<HTMLSelectElement>(t('dispatch.roleModelLabel', { role: '功能开发' }))
  expect(select.selectedOptions[0]!.textContent).toBe('alpha')
  fireEvent.click(screen.getByText('批准并开工'))
  expect(document.activeElement).toBe(select)
  expect(screen.queryByLabelText('项目名称')).toBeNull()
})

it.each([false, true])('立项和项目选单仅审查岗过滤不支持的 Antigravity 模型（开工 %s）', fixed => {
  const model = (id: string) => ({ id, name: id, efforts: ['high'] })
  const models = { claude: [], codex: [], antigravity: ['other', 'gemini-ok', 'claude-ok'].map(model) }
  const bots = (['review', 'test'] as const).map(kind => ({ kind, agent: 'antigravity' as const, name: kind, model: 'gemini-ok', effort: 'high', duty: '核对', write: false }))
  render(<Bots proposal={{ bots, version: 1, spares: [] }} models={models} off={[]} t={t} readOnly={false} locked={false} fixed={fixed} onBot={vi.fn()} />)
  const options = (role: string) => [...screen.getByLabelText<HTMLSelectElement>(t('dispatch.roleModelLabel', { role })).options].map(o => o.value)
  expect(options('review')).toEqual(['gemini-ok', 'claude-ok'])
  expect(options('test')).toEqual(['other', 'gemini-ok', 'claude-ok'])
})

it.each([false, true])('没有专用角色的组合只选助手，旧型号和强度不显示，换回后可选模型（开工 %s）', async fixed => {
  const model = (id: string) => ({ id, name: id, efforts: ['high'] })
  const models = { claude: [model('opus')], codex: [model('alpha')], antigravity: [model('gemini-ok')] }
  const bots = ([['ui', 'codex'], ['copy', 'codex'], ['review', 'claude'], ['backend', 'claude'], ['test', 'claude']] as const)
    .map(([kind, agent]) => ({ kind, agent, name: kind, model: models[agent][0]!.id, modelName: '历史型号', effort: 'high', duty: '核对', write: false }))
  const change = vi.fn(async () => true)
  const { container } = render(<Bots proposal={{ bots, version: 1, spares: [] }} models={models} off={[]} t={t} readOnly={false} locked={false} fixed={fixed} onBot={change} />)
  const select = (role: string) => screen.getByLabelText<HTMLSelectElement>(t('dispatch.roleModelLabel', { role }))
  for (const bot of bots) {
    expect(select(bot.kind).selectedOptions[0]!.textContent).toBe('跟随默认分工')
    expect(screen.queryByLabelText(t('dispatch.roleEffortLabel', { role: bot.name }))).toBeNull()
  }
  expect(container.textContent).not.toContain('历史型号')
  const ui = select('ui')
  expect([...ui.options].filter(o => o.textContent === '跟随默认分工')).toHaveLength(2)
  fireEvent.change(ui, { target: { value: ui.options[ui.options.length - 1]!.value } })
  await waitFor(() => expect(change).toHaveBeenCalledWith('ui', { agent: 'antigravity', model: '', effort: '' }))
  fireEvent.change(ui, { target: { value: 'opus' } })
  await waitFor(() => expect(screen.getByLabelText(t('dispatch.roleEffortLabel', { role: 'ui' }))).toBeTruthy())
  expect(container.textContent).not.toContain('历史型号')
})
