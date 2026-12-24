import type { SavedDraft } from '../shared/project.ts'
import type { DraftStore, Letter } from './draft-store.ts'
import type { Groups } from './groups.ts'

/**
 * 他点了发送的一句话：先把整句存下，再交给群，群收下了才清掉。中途退出、断电，重开后都还看得到原话。
 * 没收下的记成没送到，不在这里清：界面把字放回输入框、草稿存上以后，自己来清。
 */
export async function sendLetter<T>(letter: Letter, { drafts, groups, hand, taken, later, already }: {
  drafts: Pick<DraftStore, 'read' | 'sending' | 'unsent' | 'dropSent' | 'clear'>
  groups: Pick<Groups, 'delivered'>
  hand(): Promise<T>
  taken(answer: T): boolean
  /** 收下以后还要过一会儿才知道送没送到的：arrived 等到有结果，settled 是记好以后说一声。等的时候退出，整句还在盘上，重开后再查。 */
  later?: { arrived(): Promise<boolean>; settled(): void }
  /** 上次说不准有没有送到的那句，查到已经送到了交回什么。另开的事由 openThing() 自己按编号先查，不用带。 */
  already?: T
}): Promise<T | 'unsaved'> {
  const saved = await drafts.read().catch(() => undefined), draft = saved?.drafts.find(({ place }) => place === `say:${letter.root}`)?.value as Partial<SavedDraft> | undefined
  // 放回输入框的那句，信已经清了，编号记在草稿里。
  const before = saved?.letters.find(({ id }) => id === letter.id) ?? (draft?.letter === letter.id ? letter : undefined)
  if (before && already !== undefined && await groups.delivered(before).catch(() => 'unsure') === 'sent') {
    await drafts.clear(letter.id)
    return already
  }
  try { await drafts.sending(letter) } catch { return 'unsaved' }
  // 说话框里存着的草稿就是这一句的，马上清掉，不然这时断电，重开后两份都在，他会再发一遍。别的页面发的意见不动它。
  await drafts.dropSent(letter)
  // 改不成也不要紧：整句还在盘上，重开后会再查一遍。
  const settle = (sent: boolean) => sent ? drafts.clear(letter.id) : drafts.unsent(letter).catch(() => {})
  const answer = await hand(), got = taken(answer)
  if (got && later) void later.arrived().then(settle).then(later.settled).catch(() => {})
  else await settle(got)
  return answer
}
