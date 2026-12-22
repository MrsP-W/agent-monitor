// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { DispatchCommittee, openCase } from '../../src/renderer/workbench/DispatchCommittee.tsx'
import { DispatchPage, resetDispatchMemory } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { charterPrefix, buildProblems, type CommitteeBridge, type CommitteeCase } from '../../src/shared/committee.ts'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'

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
  const approve = vi.fn(async () => {
    item = { ...item, stage: 'started', build: { done: 5 }, approved: { name, at, dir, key, step: 0 } }
    changed()
    return true
  })
  const bridge = {
    committee: {
      onChange(listener: () => void) { changed = listener; return () => {} },
      read: async () => ({ home, cases: [item], members: [], models: { claude: [], codex: [], antigravity: [] } }),
      checkName: async () => 'ok', approve,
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
  expect(approve).toHaveBeenCalledWith('立项', name, home)
  expect(bridge.chat).toHaveBeenCalledWith(key)
  const charter = (await screen.findByText('已写入岗位分工和本期不做的事项')).closest('details')!
  expect(charter.open).toBe(false)
  expect(charter.textContent).toContain('岗位分工\n- 总负责')
  fireEvent.click(screen.getByText('查看立项书'))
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
    snapshot={{ home: '/项目', cases: [item], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }}
    t={t} now={at} hasGroup={() => false} onBack={vi.fn()} onOpenGroup={vi.fn()} />)
  expect(screen.getByRole('status').textContent).toBe('创建「资料册」已中断')
  const alert = screen.getByRole('alert')
  expect(alert.children[0]!.textContent).toBe('第 2 步中断，前 1 步已完成，无需重做。')
  expect(alert.children[1]!.textContent).toContain({
    identity: '提交姓名和邮箱', occupied: '同名文件夹', quit: '应用已退出', claude: 'Claude Code', other: '错误记录',
  }[broken])
  expect(alert.textContent).toContain('已创建的文件和项目群会保留')
  fireEvent.click(screen.getByRole('button', { name: broken === 'quit' ? '返回立项书' : '继续创建' }))
  if (broken === 'quit') {
    expect(back).toHaveBeenCalledWith(id)
    return
  }
  expect(resume).toHaveBeenCalledWith(id)
})
