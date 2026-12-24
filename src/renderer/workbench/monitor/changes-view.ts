import type { ChangeFile, ChangeLine, ChangePlace, ChangesSnapshot, ChangeText } from '../../../shared/changes.ts'
import { maxGroupText, openAsks, type GroupChat, type GroupInfo, type GroupSay } from '../../../shared/dispatch.ts'
import { folderName, type DispatchText } from './dispatch-view.ts'

type Text = DispatchText

/** 从「看改动」「看效果」发话的结果：held 是群里有事等他定，这时发会被当成对那道题的回答，所以没发。 */
export type AsideSay = GroupSay | 'held'
/** 群里有等拍板或等授权的事。 */
export const groupHeld = (group: Pick<GroupInfo, 'waiting'>, chat: Pick<GroupChat, 'messages'> | null | undefined) => group.waiting || (chat ? openAsks(chat.messages).size > 0 : false)
/** 他这次亲手写的话，连同群里的整句一起交给后台：点名派活只看它，自动带上的代码、路径、报错和页面文字里碰巧有 @ 某一家的不算，原文也不改。 */
export const ownWords = (notes: readonly { readonly text: string }[]) => notes.map(note => note.text).join('\n')

/** 总指挥写在某一行或整个文件上、还没发回群里的一条意见。 */
export interface ChangeNote {
  readonly id: string
  /** ChangePlace.id，文件夹的完整路径。 */
  readonly place: string
  readonly main?: true | undefined
  readonly branch?: string | undefined
  /** 不带就是还没提交的改动。 */
  readonly commit?: { readonly sha: string; readonly title: string } | undefined
  readonly path: string
  /** 像存密码的文件：发回群里时只说路径、行号和意见，不带那一行原文。文件后来离开清单也一直带着。 */
  readonly secret?: true | undefined
  /** 不带就是对整个文件说的。 */
  readonly line?: ChangeLine | undefined
  readonly text: string
  /** 写完以后那一行变了（line）、文件已经不在改动里（file），或文件夹换了分支（branch）；意见仍留着。 */
  readonly stale?: 'line' | 'file' | 'branch' | undefined
}

/** 一个文件在这一页里的身份：哪个文件夹、哪次提交（没有就是还没提交）、哪个路径。 */
export const fileKey = (place: string, path: string, commit?: string) => `${place}\n${commit ?? ''}\n${path}`
export const noteFileKey = (note: Pick<ChangeNote, 'place' | 'path' | 'commit'>) => fileKey(note.place, note.path, note.commit?.sha)
/** 一行在一个文件里的身份：新加的、没变的认现在的行号，删掉的认原来的行号。 */
export const lineKey = (line: Pick<ChangeLine, 'kind' | 'was' | 'now'>) => line.kind === 'removed' ? `-${line.was}` : `+${line.now}`

/** 路径拆成名字和所在文件夹。 */
export function splitPath(path: string): { name: string; dir: string } {
  // 结尾带斜杠的是整个文件夹，名字连斜杠一起留着。
  const at = path.lastIndexOf('/', path.length - 2)
  return at < 0 ? { name: path, dir: '' } : { name: path.slice(at + 1), dir: path.slice(0, at) }
}

/** 清单里一个文件夹的名字：主文件夹就叫主文件夹，其余写分支名，没在分支上的写文件夹名。 */
export function placeTitle(place: { readonly id: string; readonly main?: true | undefined; readonly branch?: string | undefined }, t: Text): { title: string; side: string } {
  if (place.main) return { title: t('dispatch.changes.place.main'), side: place.branch ?? '' }
  return place.branch ? { title: t('dispatch.changes.place.branch', { branch: place.branch }), side: folderName(place.id) } : { title: t('dispatch.changes.place.other'), side: folderName(place.id) }
}

/** 没改过勾选时：像存密码的文件不勾，写了意见还没发出去的也不勾（免得把还要改的一起提交），其余都勾。 */
export const pickedByDefault = (file: Pick<ChangeFile, 'secret'>, noted = false) => file.secret !== true && !noted
/** 这个文件夹里还没提交、写了意见没发出去的文件。 */
export function notedPaths(place: string, notes: readonly ChangeNote[]): ReadonlySet<string> {
  return new Set(notes.filter(note => note.place === place && !note.commit).map(note => note.path))
}
export function pickedPaths(place: Pick<ChangePlace, 'files'>, picks: ReadonlyMap<string, boolean> | undefined, noted?: ReadonlySet<string>): string[] {
  return place.files.filter(file => picks?.get(file.path) ?? pickedByDefault(file, noted?.has(file.path))).map(file => file.path)
}
/** 填提交说明用的目标：「看改动」「看效果」里「发回去改」「让他们修」自己拼的话不算一件事，往前找总指挥原来说的那件。tasks 按新到旧排。 */
export function saidGoal(tasks: readonly { readonly goal: string }[], t: Text): string {
  const ours = [t('dispatch.changes.say.head', { n: '\n' }), t('dispatch.changes.say.refused', { place: '', detail: '' }), t('dispatch.preview.say.head', { n: '\n' }), t('dispatch.preview.say.failed', { why: '', detail: '' })].map(text => text.split('\n')[0]!)
  return tasks.find(task => !ours.some(head => task.goal.trim().startsWith(head.trim())))?.goal ?? ''
}
/** 提交说明默认填现在这件事的目标；这个文件夹列出的提交里已经有同名的，就留空让他自己写，免得连着几次提交重名。 */
export function defaultSay(place: Pick<ChangePlace, 'commits'>, goal: string): string {
  const text = goal.trim(), first = text.split('\n')[0]!.trim()
  return place.commits.some(commit => commit.title.trim() === text || commit.title.trim() === first) ? '' : goal
}

export const sameLine = (a: ChangeLine, b: ChangeLine) => a.kind === b.kind && a.was === b.was && a.now === b.now && a.text === b.text

/**
 * 一个文件的内容重新读回来以后，核对写在它上面的意见还对不对得上。before 是上一次读到的内容。
 * 行号和原文都没变的照旧。整行只是挪了位置的跟过去，但要拿得准：上一次的内容里只有这一处、新内容里也只有一处，并且那一行上没有别的意见；
 * 拿不准的标成「这行已经变了」，宁可让他再看一眼，也不把意见挂到别的代码上。文件读不到了，这个文件上的意见都标成文件不在了。
 * 没有变化时返回原来那份，方便调用方跳过更新。
 */
export function settleNotes(notes: readonly ChangeNote[], key: string, text: ChangeText | null, before?: ChangeText | null): readonly ChangeNote[] {
  const lines = text?.hunks.flat() ?? [], old = before?.hunks.flat() ?? []
  // 文件夹换了分支的，读到的是另一个分支的内容，不拿来核对。
  const mine = notes.filter(note => noteFileKey(note) === key && note.stale !== 'branch')
  const alike = (list: readonly ChangeLine[], line: ChangeLine) => list.filter(item => item.kind === line.kind && item.text === line.text)
  /** 原地对得上的意见占着的行，和每条想挪的意见想去的行：两条意见不落到同一行上。 */
  const taken = new Map<string, number>()
  const goal = new Map<ChangeNote, ChangeLine>()
  if (text) for (const note of mine) {
    const line = note.line
    if (!line) continue
    if (lines.some(item => sameLine(item, line))) { taken.set(lineKey(line), (taken.get(lineKey(line)) ?? 0) + 1); continue }
    const there = alike(lines, line)
    if (note.stale || there.length !== 1 || alike(old, line).length !== 1) continue
    goal.set(note, there[0]!)
    taken.set(lineKey(there[0]!), (taken.get(lineKey(there[0]!)) ?? 0) + 1)
  }
  let touched = false
  const next = notes.map(note => {
    if (noteFileKey(note) !== key || note.stale === 'branch') return note
    let settled: ChangeNote = note
    if (text === null) settled = { ...note, stale: 'file' }
    else if (!note.line) settled = note.stale ? { ...note, stale: undefined } : note
    else if (lines.some(item => sameLine(item, note.line!))) settled = note.stale ? { ...note, stale: undefined } : note
    else {
      const to = goal.get(note)
      settled = to && taken.get(lineKey(to)) === 1 ? { ...note, line: to, stale: undefined } : { ...note, stale: 'line' }
    }
    if (settled !== note && (settled.stale !== note.stale || settled.line !== note.line)) { touched = true; return settled }
    return note
  })
  return touched ? next : notes
}

/**
 * 清单重新读回来以后，核对每条意见的文件还在不在改动里，顺便记下它是不是像存密码的文件（记上了就不再去掉）。
 * 还没提交的意见说的是写的时候那个分支上的内容：文件夹换了分支就标出来，换回来再照常核对。
 * 清单没列全（total 超出）的文件夹判断不了，原样留着。已经提交的内容不会变，那次提交只是没列在清单里时也原样留着。
 */
export function settleFiles(notes: readonly ChangeNote[], snapshot: ChangesSnapshot): readonly ChangeNote[] {
  let touched = false
  const next = notes.map(note => {
    const place = snapshot.places.find(item => item.id === note.place)
    const commit = note.commit && place?.commits.find(item => item.sha === note.commit!.sha)
    const unsure = note.commit ? !commit : place !== undefined && place.total !== undefined && place.total > place.files.length
    const file = (note.commit ? commit?.files : place?.files)?.find(item => item.path === note.path)
    let settled = note
    if (file?.secret && !note.secret) settled = { ...settled, secret: true }
    if (place && !note.commit && place.branch !== note.branch) { if (note.stale !== 'branch') settled = { ...settled, stale: 'branch' } }
    else if (file && (note.stale === 'file' || note.stale === 'branch')) settled = { ...settled, stale: undefined }
    else if (!file && !unsure && note.stale !== 'file') settled = { ...settled, stale: 'file' }
    if (settled !== note) touched = true
    return settled
  })
  return touched ? next : notes
}

/** 引用的原文最多带这么多字，再长的行截断：三家凭行号和开头就能找到。 */
const QUOTE_LIMIT = 300
const clip = (text: string, limit: number) => { const chars = Array.from(text); return chars.length > limit ? `${chars.slice(0, limit).join('')}…` : text }

/** 「主文件夹 /路径（分支 main）」：三家要靠完整路径找到是哪一份。 */
export function placeSaid(place: Pick<ChangeNote, 'place' | 'main' | 'branch'>, t: Text): string {
  return t(place.main ? 'dispatch.changes.say.main' : 'dispatch.changes.say.tree', { dir: place.place }) + (place.branch ? t('dispatch.changes.say.branch', { branch: place.branch }) : '')
}
function lineSaid(note: ChangeNote, t: Text): string {
  const line = note.line
  if (!line) return t('dispatch.changes.say.whole')
  return line.kind === 'removed' ? t('dispatch.changes.say.lineOld', { n: line.was }) : t('dispatch.changes.say.line', { n: line.now })
}

/**
 * 把全部意见拼成发回群里的一段话：每条写清哪个文件夹和分支、哪次提交或还没提交、哪个文件、第几行、那一行原文和意见。
 * 像存密码的文件不带原文：这段话会发给模型，密码不能跟着出去。
 * 不在这里截断，超没超 maxGroupText 由调用方在发之前告诉总指挥。
 */
export const notesText = (notes: readonly ChangeNote[], t: Text, thing: boolean | 'ended' = false) => [t('dispatch.changes.say.head', { n: notes.length }), ...notesSaid(notes, t, thing)].join('\n\n')
/** 副本没了，这几条要另外发：拼成一段，连同哪几段不是他写的（点名派活不看）。 */
export function notesMoved(notes: readonly ChangeNote[], t: Text): { text: string; quoted: [from: number, to: number][] } {
  let text = t('dispatch.changes.say.head', { n: notes.length }), from = 0
  const quoted: [number, number][] = []
  for (const [index, said] of notesSaid(notes, t, 'ended').entries()) {
    const own = notes[index]!.text.trim(), at = text.length + 2 + said.lastIndexOf(own)
    quoted.push([from, at]); from = at + own.length
    text += `\n\n${said}`
  }
  if (from < text.length) quoted.push([from, text.length])
  return { text, quoted }
}
/** 每条一段；ended 是那份副本已经没了，不再说它在哪。 */
function notesSaid(notes: readonly ChangeNote[], t: Text, thing: boolean | 'ended'): string[] {
  return notes.map((note, index) => {
    // 另开的事只有它那一份副本，改动是和项目比出来的，不分提交没提交。
    const where = (thing ? [thing !== 'ended' && t('dispatch.thing.say.place', { dir: note.place }), note.path, lineSaid(note, t)].filter(Boolean)
      : [placeSaid(note, t), note.commit ? t('dispatch.changes.say.commit', { sha: note.commit.sha.slice(0, 12), title: note.commit.title }) : t('dispatch.changes.say.open'), note.path, lineSaid(note, t)]).join('，')
    const stale = note.stale ? t(`dispatch.changes.say.stale.${note.stale}`) : ''
    return [`${index + 1}. ${where}${stale}`, note.line && !note.secret && `   ${t('dispatch.changes.say.was', { text: clip(note.line.text.trim(), QUOTE_LIMIT) })}`, `   ${t('dispatch.changes.say.note', { text: note.text.trim() })}`].filter(Boolean).join('\n')
  })
}
export const notesTooLong = (text: string) => text.length > maxGroupText

/** 提交前检查没过时发回群里的话。检查的输出只带最后一段，保证不超过一句话的上限。 */
export function refusedText(place: { readonly id: string; readonly main?: true | undefined; readonly branch?: string | undefined }, detail: string, t: Text): string {
  const said = placeSaid({ place: place.id, main: place.main, branch: place.branch }, t)
  const room = maxGroupText - t('dispatch.changes.say.refused', { place: said, detail: '' }).length - 1
  const tail = detail.trim(), kept = tail.length > room ? `…${tail.slice(tail.length - room + 1)}` : tail
  return t('dispatch.changes.say.refused', { place: said, detail: kept })
}

/** 清单里最多列这么多个文件，多的写「还有几个」。 */
export const MERGE_PATHS = 20
/**
 * 合回时两边改到了同一处：请这件事自己在副本里合好。文件多了只列前面的。
 * 整句不超过一句话的上限：路径只列完整的，放不下的和多出来的一起写成「还有几个」。
 */
export const conflictText = (paths: readonly string[], t: Text) => mergePathsText('conflict', paths, paths.length, t)
/** 副本里有带不进项目的：nested 是自带版本记录的文件夹，left 是没入库的文件，stray 是原来那条分支上的提交。发回这件事去处理。 */
export function mergePathsText(kind: 'conflict' | 'nested' | 'left' | 'stray', paths: readonly string[], total: number, t: Text): string {
  const more = (n: number) => t('dispatch.thing.merge.pathsMore', { n })
  let room = maxGroupText - t(`dispatch.thing.say.${kind}`, { paths: '' }).length
  const listed: string[] = []
  for (const path of paths.slice(0, MERGE_PATHS)) {
    const line = `- ${path}`, left = total - listed.length - 1
    // 列了这一条以后，还要留得下后面那句「还有几个」。
    if (line.length + 1 + (left > 0 ? more(left).length + 1 : 0) > room) break
    listed.push(line); room -= line.length + 1
  }
  if (total > listed.length) listed.push(more(total - listed.length))
  return t(`dispatch.thing.say.${kind}`, { paths: listed.join('\n') })
}
/** 合回时项目自己的检查没过：原话发回这件事去修。检查的输出只带最后一段，保证不超过一句话的上限。 */
export function mergeRefusedText(detail: string, t: Text): string {
  const room = maxGroupText - t('dispatch.thing.say.refused', { detail: '' }).length - 1
  const tail = detail.trim(), kept = tail.length > room ? `…${tail.slice(tail.length - room + 1)}` : tail
  return t('dispatch.thing.say.refused', { detail: kept })
}
