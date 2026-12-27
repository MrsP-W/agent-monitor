import type { RoomMember } from './rooms.ts'

export const everyone = '所有人'

// 群里两种开发都属于开发类，按岗位名分别点名、交接。立项书用两个编号分别选模型。
export const posts = {
  lead: { kind: 'lead', name: '总负责', agent: 'claude', duty: '安排任务并验收，亲自审查核心开发的改动，自己写的请审查岗位把关。' },
  ui: { kind: 'ui', name: '界面设计', agent: 'claude', duty: '设计页面的样子和操作方式，做好样稿请用户确认。' },
  routine: { kind: 'backend', name: '常规开发', agent: 'antigravity', duty: '做验收要求清楚的功能、同类入口和照样调整的排版，写完请审查岗位把关。' },
  backend: { kind: 'backend', name: '核心开发', agent: 'codex', duty: '做涉及钱、权限、登录或数据迁移的改动，只交给总负责审。' },
  review: { kind: 'review', name: '审查', agent: 'codex', duty: '审查常规开发的改动，自己写的不能自己审，核心开发的改动交给总负责审。' },
  test: { kind: 'test', name: '测试', agent: 'codex', duty: '实际运行项目，按用户的用法逐项验证，报告结果并复测。' },
  copy: { kind: 'copy', name: '文案', agent: 'antigravity', duty: '担任文案顾问，给界面文字和使用说明提修改建议。' },
  research: { kind: 'research', name: '调研', agent: 'gemini', duty: '查找公开资料，说明结论和出处。' },
} as const

export type BotKind = Exclude<keyof typeof posts, 'research'>
export const botKinds = Object.keys(posts).filter((key): key is BotKind => key !== 'research')
export const roomPosts: readonly RoomMember[] = Object.values(posts)
export function postOf({ kind, name }: Pick<RoomMember, 'kind' | 'name'>) {
  if (kind === 'other') return undefined
  return kind === 'backend' && name === posts.routine.name ? posts.routine : posts[kind]
}

type Assignment = { kind: RoomMember['kind'] | BotKind; agent: RoomMember['agent']; name?: string }
export const reviewHelp = '审查请选 Codex。Codex 写的请让 Claude 担任总负责来审，其他开发岗位也要有另一家把关。'

export const reviewRule = '自己写的不能自己审，Antigravity 不做审查。'

export function reviewerFor<T extends Assignment>(writer: T, team: readonly T[]) {
  const review = team.find(m => m.kind === 'review' && m.agent === posts.review.agent && m.agent !== writer.agent)
  const lead = team.find(m => m.kind === 'lead' && m.agent === posts.lead.agent && m.agent !== writer.agent)
  return writer.kind === 'routine' || writer.name === posts.routine.name ? review ?? lead : lead ?? review
}
export function clashes(team: readonly Assignment[]) {
  if (team.some(m => m.kind === 'review' && m.agent !== posts.review.agent)) return true
  return team.some(m => (m.kind === 'backend' || m.kind === 'routine') && !reviewerFor(m, team))
}

// 旧群改名、改权限或原样保存时，不要求先调整分工。
export function reviewProblem(members: readonly RoomMember[], old?: readonly RoomMember[]) {
  if (old && members.length === old.length && members.every((m, i) => {
    const before = old[i]!
    return m.kind === before.kind && m.name === before.name && m.agent === before.agent &&
      m.model === before.model && m.effort === before.effort && m.duty === before.duty && m.readOnly === before.readOnly
  })) return false
  return clashes(members)
}
