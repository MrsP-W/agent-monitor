import type { ProjectSnapshot, StageState } from './project.ts'

/**
 * 群顶部那一条现在说什么，和这个项目有几件等他。
 * 左栏、全部项目、群标题、菜单栏和提醒都从这里数，不各数各的。
 */

export type HeadKind = 'running' | 'verifying' | 'down' | 'unclear' | 'broken' | 'failed' | 'unsure' | 'undone' | StageState
/** 按钮带去哪：investigate 开一件事去查；thing 看正在查的那件；live 上线情况；release 上线清单；stage 看结果；pick 选阶段；start 开始这一阶段。 */
export type HeadGo = 'investigate' | 'thing' | 'live' | 'release' | 'stage' | 'pick' | 'start'
export interface Headline { readonly kind: HeadKind; readonly tone: 'ask' | 'bad' | 'live' | 'calm'; readonly go?: HeadGo }

const stages: Record<StageState, Omit<Headline, 'kind'>> = {
  // 等他答的那道题自己已经算一件，停在半路的那件自己写明了原因，这里都不再算。
  idle: { tone: 'ask', go: 'start' }, doing: { tone: 'live' }, asked: { tone: 'calm' }, halted: { tone: 'calm' }, checking: { tone: 'live' }, release: { tone: 'ask', go: 'release' },
  review: { tone: 'ask', go: 'stage' }, changed: { tone: 'ask', go: 'stage' }, unchecked: { tone: 'ask', go: 'stage' },
  confirm: { tone: 'ask', go: 'pick' }, final: { tone: 'ask', go: 'stage' }, closed: { tone: 'calm' },
}
/** 退下来以后项目内容还没变过：清单里仍是刚退掉的那一版，不催他看清单、看结果；展开以后还能自己点进去。 */
const afterUndo: readonly StageState[] = ['release', 'review', 'changed', 'unchecked', 'final']
const justUndone = ({ release }: ProjectSnapshot) => release?.undone !== undefined && !release.undone.changed

/** 一件一件等他的，最要紧的在前：网站打不开、上线结果不清楚、记录坏了、上线没成、要他看是不是新版、等他定的。检查和上线的步骤不在这里催：合回、上线用到时再请他看。 */
function matters(snapshot: ProjectSnapshot): Headline[] {
  const { stage, release, patrol, broken } = snapshot, run = release?.now, found: Headline[] = []
  // 立项书读不出来时连第几阶段也不知道，这份坏了照样算一件。
  if (!stage) return broken.length > 0 ? [{ kind: 'broken', tone: 'bad' }] : found
  if (patrol?.outage) found.push({ kind: 'down', tone: 'bad', go: patrol.outage.thing === undefined ? 'investigate' : 'thing' })
  if (run?.state === 'unclear') found.push({ kind: 'unclear', tone: 'bad', go: 'live' })
  if (broken.length > 0) found.push({ kind: 'broken', tone: 'bad' })
  if (run?.state === 'failed') found.push({ kind: 'failed', tone: 'bad', go: 'live' })
  if (run?.state === 'live' && run.proof === 'reachable') found.push({ kind: 'unsure', tone: 'ask', go: 'live' })
  const own = stages[stage.state]
  // 上线正在跑、没成、不清楚，或刚退下来：不同时再催他看上线清单。
  const settled = (stage.state === 'release' && run !== undefined && run.state !== 'kept' && (run.state !== 'live' || run.proof === 'reachable')) || (justUndone(snapshot) && afterUndo.includes(stage.state))
  if (own.tone === 'ask' && !settled) found.push({ kind: stage.state, ...own })
  return found
}

/** 同时有几件时只说最要紧的一件，最多一个按钮。正在上线、退回的排最前：是他刚点的。 */
export function headline(snapshot: ProjectSnapshot): Headline | undefined {
  const { stage, release } = snapshot, run = release?.now
  if (!stage) return undefined
  if (run?.state === 'running' || run?.state === 'verifying') return { kind: run.state, tone: 'live', go: 'live' }
  return matters(snapshot)[0] ?? (justUndone(snapshot) && afterUndo.includes(stage.state) ? { kind: 'undone', tone: 'calm' } : { kind: stage.state, ...stages[stage.state] })
}

/** 这个项目等他处理的每一件；limit 是用量到线或读不到，还没选怎么办。 */
export const waits = (snapshot: ProjectSnapshot): (HeadKind | 'limit')[] => [...matters(snapshot).map(item => item.kind), ...(snapshot.limits.hit && !snapshot.limits.hit.put && !snapshot.limits.hit.idle && !snapshot.limits.hit.go ? ['limit' as const] : [])]

/** 总看板、菜单栏和提醒里的一句话，单独看也要明白是什么事。{go} 是上线、交付还是退回。 */
const says: Partial<Record<HeadKind | 'limit', string>> = {
  down: '网站打不开', unclear: '不清楚{go}成没成', broken: '有记录读不出来', failed: '{go}没成功', unsure: '{go}好了，等你看一眼是不是新版',
  idle: '下一阶段还没开始', review: '这一阶段做完了，等你看结果', changed: '核对后内容又改了，等你重新核对', unchecked: '还没核对出来',
  confirm: '先说现在做到第几阶段', final: '各阶段都做完了，等你总验收',
}
/** 只收 waits() 给出的那几种。 */
export function headText(kind: HeadKind | 'limit', { patrol, release, limits }: ProjectSnapshot): string {
  const site = patrol?.site !== undefined
  if (kind === 'release') return site ? '网站做好了，等你看上线清单' : '成品做好了，等你看交付清单'
  if (kind === 'unsure' && release?.now?.kind === 'rollback') return '退回好了，等你看一眼换回来了没有'
  if (kind === 'limit') return limits.hit?.kind === 'unread' ? '读不到用量，等你选怎么办' : '用量到线了，等你选怎么办'
  return says[kind]!.replace('{go}', release?.now?.kind === 'rollback' ? '退回' : site ? '上线' : '交付')
}
/** 同一件事每次一样，换一次就不一样：阶段看第几个，上线看是哪一次，用量看哪一天。 */
export function headId(key: string, kind: HeadKind | 'limit', { stage, release }: ProjectSnapshot, day: string): string {
  const which = kind === 'limit' ? day : ['unclear', 'failed', 'unsure'].includes(kind) ? release!.now!.id : kind === 'down' || kind === 'broken' ? 'now' : stage!.step
  return `head:${key}:${kind}:${which}`
}
