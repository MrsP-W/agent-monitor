import { randomUUID } from 'node:crypto'
import type { CommitteeCase } from '../../src/shared/committee.ts'
import type { GroupMessage, GroupThing } from '../../src/shared/dispatch.ts'

interface ThingEntry extends GroupThing {
  root: string
  projectBranch: string
  copy: string
  branch: string
  base: string
  merging?: { sha: string; branch: string }
  removing?: true
}

export const key = 'dir:/shop'
export const message = (id: string, text: string, from: GroupMessage['from'] = 'me', kind: GroupMessage['kind'] = 'say', at = 1): GroupMessage => ({ id, at, from, kind, text })
export const thing = (change: Partial<ThingEntry> = {}): ThingEntry => ({ parent: key, title: '加搜索', state: 'open', openedAt: 1, root: '/shop', projectBranch: 'main', copy: '/copies/1/shop', branch: 'monitor/1', base: 'b', ...change })
export const standard = (items: unknown[], more: object = {}) => ({ items, doer: [], original: {}, seen: {}, costs: [], ...more })
export const automation = (change: object = {}) => ({ parent: key, since: 1, rule: { id: randomUUID(), time: '09:00', kind: 'say', text: '看看昨天的订单', paused: false, createdAt: 1, ...change } })

/** 每个阶段都能被立项那边读回来的一份。 */
export function committeeCase(stage: CommitteeCase['stage'], id: string = randomUUID()): Omit<CommitteeCase, 'merger' | 'views'> & { missing: never[]; reports: CommitteeCase['views'] } {
  const bot = { kind: 'lead', agent: 'claude', model: 'opus', name: '总负责', effort: 'high', duty: '安排任务', write: true }
  const proposal = { version: 1, title: '网店', days: { smooth: 1 }, milestones: [{ id: randomUUID(), title: '能搜索', see: '首页', pass: ['能搜到书'], tasks: 1, wait: 0, day: 1 }],
    bots: [bot], spares: [], done: ['能下单'], skip: [], deliver: [], disputes: [], opinions: [], absent: [], changes: [], risks: [] } as unknown as CommitteeCase['proposal']
  return { id, idea: '做个网店', at: 1, stage, questions: [], answers: [], seats: [], picks: {}, missing: [], ...{ files: [], replies: {}, reports: {} },
    ...(stage === 'ready' || stage === 'started') && { proposal: proposal! },
    ...stage === 'started' && { approved: { at: 1, name: '网店', dir: '/shop/网店' }, build: { done: 3 } } }
}
