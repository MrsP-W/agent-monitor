import { expect, it } from 'vitest'
import { agentQuotas } from '../../src/main/agent-quota.ts'
import type { LocalQuota } from '../../src/main/ipc.ts'
import { openAsks, type GroupMessage } from '../../src/shared/dispatch.ts'
import { taskParts } from '../../src/shared/group-tasks.ts'

const now = Date.UTC(2026, 11, 20, 8), hour = 3_600_000
const quota = (usedPercent: number, more: Partial<LocalQuota> = {}): LocalQuota => ({ usedPercent, observedAt: now, windowMinutes: 10080, resetsAt: now + 100 * hour, source: 'codexbar', ...more })
const states = (snapshot: Parameters<typeof agentQuotas>[0]) => agentQuotas(snapshot, now).map(item => [item.agent, item.state, item.window])

it('用完、快用完、够用分得清；两个窗口看紧的那个', () => {
  expect(states({ claude: { quotas: [quota(20), quota(100, { windowMinutes: 300, resetsAt: now + hour })] }, codex: { quotas: [quota(92)] }, antigravity: { quotas: [quota(10)] } }))
    .toEqual([['claude', 'out', '5h'], ['codex', 'low', 'week'], ['antigravity', 'ok', 'week']])
  // 五小时窗口过了三小时用了八成，不到一小时就会用完。
  expect(states({ claude: { quotas: [quota(80, { windowMinutes: 300, resetsAt: now + 2 * hour })] } })).toEqual([['claude', 'low', '5h']])
})

it('太旧、过了重置时间、读失败的都当作不知道', () => {
  expect(states({ claude: { quotas: [quota(100, { observedAt: now - hour })] }, codex: { quotas: [quota(100, { resetsAt: now - 1 })] }, antigravity: { state: 'error', quotas: [quota(100)] } })).toEqual([])
})

it('Codex 有点数余额时还能接活；Antigravity 有一组能用就算能用', () => {
  expect(states({ codex: { creditsRemaining: 5, quotas: [quota(100)] }, antigravity: { quotas: [quota(100, { group: 'Gemini' }), quota(30, { group: 'Claude/GPT' })] } }))
    .toEqual([['codex', 'ok', 'week'], ['antigravity', 'ok', 'week']])
  expect(states({ codex: { creditsRemaining: 0, quotas: [quota(100)] }, antigravity: { quotas: [quota(100, { group: 'Gemini' }), quota(100, { group: 'Claude/GPT' })] } }))
    .toEqual([['codex', 'out', 'week'], ['antigravity', 'out', 'week']])
  // 没标分组的读数不能当成第三组来顶。
  expect(states({ antigravity: { quotas: [quota(100, { group: 'Gemini' }), quota(100, { group: 'Claude/GPT' }), quota(20)] } })).toEqual([['antigravity', 'out', 'week']])
})

it('自己打字不算允许：等着的权限询问全部作废，别的问题照旧只关最近一题；失效的也关掉', () => {
  const message = (id: string, more: Partial<GroupMessage>): GroupMessage => ({ id, at: 1, from: 'claude', kind: 'ask', text: id, ...more })
  const permit = { tool: 'Bash', detail: 'ls' }
  const asks = [message('甲', {}), message('乙', {}), message('丙', { permit }), message('丁', { permit })]
  expect([...openAsks(asks)]).toEqual(['甲', '乙', '丙', '丁'])
  expect([...openAsks([...asks, message('说', { from: 'me', kind: 'say' })])]).toEqual(['甲'])
  expect([...openAsks([...asks, message('点', { from: 'me', kind: 'say', answer: '丙' }), message('过期', { kind: 'status', expired: '丁' })])]).toEqual(['甲', '乙'])
})

it('权限询问失效后，这件事照样能做完，下一句算新的一件', () => {
  const message = (id: string, at: number, more: Partial<GroupMessage>): GroupMessage => ({ id, at, from: 'claude', kind: 'say', text: id, ...more })
  const list = [message('改首页', 1, { from: 'me' }), message('询问', 2, { kind: 'ask', permit: { tool: 'Bash', detail: 'ls' } }),
    message('失效', 3, { kind: 'status', expired: '询问' }), message('做完了', 4, { kind: 'summary' }), message('再改登录页', 5, { from: 'me' })]
  expect(taskParts(list).map(part => part.goal)).toEqual(['改首页', '再改登录页'])
})

it('指定 Gemini 时其他组不能代答，没有该组的读数就留空，点数仍能供 Codex 使用', () => {
  const other = quota(0, { group: 'Claude/GPT' })
  expect(agentQuotas({ antigravity: { quotas: [other, quota(100)] } }, now, 'Gemini')).toEqual([])
  expect(agentQuotas({ antigravity: { quotas: [other, quota(100, { group: 'Gemini' })] },
    codex: { creditsRemaining: 2, quotas: [quota(100)] } }, now, 'Gemini').map(q => [q.agent, q.state]))
    .toEqual([['codex', 'ok'], ['antigravity', 'out']])
})
