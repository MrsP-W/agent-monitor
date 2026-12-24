import { expect, it } from 'vitest'
import { failure, GroupQuota, quotaPrefix, warnings } from '../../src/main/group-quota.ts'
import { lookOf, type AgentQuota, type GroupMessage } from '../../src/shared/dispatch.ts'
import { groupTasks } from '../../src/shared/group-tasks.ts'

it('只有拒绝记为用完，按秒读恢复时间，成功提前清除，未知时间也能由后续读数补齐', () => {
  let now = new Date(2026, 11, 20, 12, 0).getTime()
  const quota = new GroupQuota(undefined, () => now)
  quota.rejected({ status: 'allowed', resetsAt: now / 1000 + 60 })
  expect(quota.out).toBe(false)
  quota.rejected({ status: 'rejected', resetsAt: now / 1000 + 60 })
  quota.result('You have hit your limit')
  now += 59_999
  expect(quota.out).toBe(true)
  now++
  expect(quota.out).toBe(false)
  quota.result('You have hit your limit')
  expect(quota.out).toBe(true)
  quota.result("You've hit your weekly limit · resets Dec 21, 1pm")
  now = new Date(2026, 11, 21, 13).getTime()
  expect(quota.out).toBe(false)
  quota.result("You've hit your 5-hour limit · resets 12:10pm")
  now = new Date(2026, 11, 22, 12, 9).getTime()
  expect(quota.out).toBe(true)
  quota.result()
  expect(quota.out).toBe(false)
})

it('不同窗口、不同助手分别提醒，足够用时不加前缀', () => {
  const item: AgentQuota = { agent: 'codex', window: '5h', state: 'out', left: 0, resetsAt: new Date(2026, 11, 20, 14, 5).getTime() }
  expect(quotaPrefix([{ ...item, state: 'ok' }])).toBe('')
  const sent: GroupMessage = { from: 'claude', kind: 'status', id: '1', at: 0, ...warnings([], [item])[0]! }
  expect(sent.text).toMatch(/Codex.*5 小时.*用完.*14:05.*换人/u)
  expect(warnings([sent], [item, { ...item, state: 'low' }, { ...item, agent: 'antigravity' }, { ...item, window: 'week' }]))
    .toMatchObject([{ text: expect.stringContaining('Antigravity') }, { text: expect.stringContaining('本周') }])
})

it('权限不继承只看，直接派出的汇报区分完成和一方失败，不替其他要求收尾', () => {
  const me: GroupMessage = { from: 'me', kind: 'say', id: '原话', text: '查', at: 1, look: true }
  const ask: GroupMessage = { from: 'claude', kind: 'ask', id: '问', text: '请确认', at: 2 }
  expect(lookOf([me], ask)).toBe(true)
  expect(lookOf([me], { ...ask, permit: { tool: 'Read', detail: '完整原文' } })).toBe(false)
  const report: GroupMessage = { from: 'codex', kind: 'report', id: '答', text: '已查', at: 3, direct: me.id }
  const state = (...messages: GroupMessage[]) => groupTasks([me, ...messages], [], false)[0]!.state
  expect(state(report)).toBe('done')
  expect(state({ ...report, direct: '另一句' })).toBe('idle')
  expect(state({ ...report, id: '失败', from: 'antigravity', kind: 'failed' }, report)).toBe('blocked')
})

it.each([
  "API Error: Request blocked before it reached Anthropic's API (HTTP 403) · the network this request came from isn't allowed: usually an unsupported region, or a VPN, proxy or hosting network",
  'API Error: Unable to connect to API (ECONNREFUSED)',
  'Unable to connect to API. Check your internet connection',
  'API Error: Connection error.',
  'Request timed out. Check your internet connection and proxy settings',
])('Claude 连不上网时写明是网络的事，不只说出错停下了：%s', text => {
  expect(failure(text)).toBe('Claude Code 连不上网，已经改的文件留着。看看网络或代理，好了再说一句就接着干。')
})

it('不是网络的出错照旧，额度和登录仍写自己的', () => {
  expect(failure('API Error: 500 Internal server error')).toBe('Claude Code 出错停下了，已经改的文件留着。再说一句就接着干。')
  expect(failure("You've hit your 5-hour limit")).toContain('额度用完了')
  expect(failure('Not logged in · Please run /login')).toContain('还没登录')
})
