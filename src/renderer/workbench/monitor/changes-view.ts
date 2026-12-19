import type { ChangeFile, ChangeLine, ChangePlace, ChangesSnapshot, ChangeText } from '../../../shared/changes.ts'
import { maxGroupText } from '../../../shared/dispatch.ts'
import { folderName, type DispatchText } from './dispatch-view.ts'

type Text = DispatchText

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
  /** 不带就是对整个文件说的。 */
  readonly line?: ChangeLine | undefined
  readonly text: string
  /** 写完以后那一行变了（line），或文件已经不在改动里（file）；意见仍留着。 */
  readonly stale?: 'line' | 'file' | undefined
}

/** 一个文件在这一页里的身份：哪个文件夹、哪次提交（没有就是还没提交）、哪个路径。 */
export const fileKey = (place: string, path: string, commit?: string) => `${place}\n${commit ?? ''}\n${path}`
export const noteFileKey = (note: Pick<ChangeNote, 'place' | 'path' | 'commit'>) => fileKey(note.place, note.path, note.commit?.sha)
/** 一行在一个文件里的身份：新加的、没变的认现在的行号，删掉的认原来的行号。 */
export const lineKey = (line: Pick<ChangeLine, 'kind' | 'was' | 'now'>) => line.kind === 'removed' ? `-${line.was}` : `+${line.now}`

/** 路径拆成名字和所在文件夹。 */
export function splitPath(path: string): { name: string; dir: string } {
  const at = path.lastIndexOf('/')
  return at < 0 ? { name: path, dir: '' } : { name: path.slice(at + 1), dir: path.slice(0, at) }
}

/** 清单里一个文件夹的名字：主文件夹就叫主文件夹，其余写分支名，没在分支上的写文件夹名。 */
export function placeTitle(place: Pick<ChangePlace, 'id' | 'main' | 'branch'>, t: Text): { title: string; side: string } {
  if (place.main) return { title: t('dispatch.changes.place.main'), side: place.branch ?? '' }
  return place.branch ? { title: t('dispatch.changes.place.branch', { branch: place.branch }), side: folderName(place.id) } : { title: t('dispatch.changes.place.other'), side: folderName(place.id) }
}

/** 没改过勾选时：像存密码的文件不勾，其余都勾。 */
export const pickedByDefault = (file: Pick<ChangeFile, 'secret'>) => file.secret !== true
export function pickedPaths(place: Pick<ChangePlace, 'files'>, picks: ReadonlyMap<string, boolean> | undefined): string[] {
  return place.files.filter(file => picks?.get(file.path) ?? pickedByDefault(file)).map(file => file.path)
}

const sameLine = (a: ChangeLine, b: ChangeLine) => a.kind === b.kind && a.was === b.was && a.now === b.now && a.text === b.text

/**
 * 一个文件的内容重新读回来以后，核对写在它上面的意见还对不对得上。
 * 行号和原文都没变的照旧；整行只是挪了位置（全文里只有一处一样的）就跟过去；找不到的标成「这行已经变了」。文件读不到了，这个文件上的意见都标成文件不在了。
 * 没有变化时返回原来那份，方便调用方跳过更新。
 */
export function settleNotes(notes: readonly ChangeNote[], key: string, text: ChangeText | null): readonly ChangeNote[] {
  const lines = text?.hunks.flat() ?? []
  let touched = false
  const next = notes.map(note => {
    if (noteFileKey(note) !== key) return note
    let settled: ChangeNote = note
    if (text === null) settled = { ...note, stale: 'file' }
    else if (!note.line) settled = note.stale ? { ...note, stale: undefined } : note
    else {
      const line = note.line
      if (lines.some(item => sameLine(item, line))) settled = note.stale ? { ...note, stale: undefined } : note
      else {
        const alike = lines.filter(item => item.kind === line.kind && item.text === line.text)
        settled = alike.length === 1 ? { ...note, line: alike[0]!, stale: undefined } : { ...note, stale: 'line' }
      }
    }
    if (settled !== note && (settled.stale !== note.stale || settled.line !== note.line)) { touched = true; return settled }
    return note
  })
  return touched ? next : notes
}

/**
 * 清单重新读回来以后，核对每条意见的文件还在不在改动里。
 * 清单没列全（total 超出）的文件夹判断不了，原样留着。
 */
export function settleFiles(notes: readonly ChangeNote[], snapshot: ChangesSnapshot): readonly ChangeNote[] {
  let touched = false
  const next = notes.map(note => {
    const place = snapshot.places.find(item => item.id === note.place)
    const cut = place !== undefined && !note.commit && place.total !== undefined && place.total > place.files.length
    const files = !place ? undefined : note.commit ? place.commits.find(item => item.sha === note.commit!.sha)?.files : place.files
    const here = files?.some(file => file.path === note.path) === true
    if (here && note.stale === 'file') { touched = true; return { ...note, stale: undefined } }
    if (!here && !cut && note.stale !== 'file') { touched = true; return { ...note, stale: 'file' as const } }
    return note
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
 * 不在这里截断，超没超 maxGroupText 由调用方在发之前告诉总指挥。
 */
export function notesText(notes: readonly ChangeNote[], t: Text): string {
  const items = notes.map((note, index) => {
    const where = [placeSaid(note, t), note.commit ? t('dispatch.changes.say.commit', { sha: note.commit.sha.slice(0, 12), title: note.commit.title }) : t('dispatch.changes.say.open'), note.path, lineSaid(note, t)].join('，')
    const stale = note.stale ? t(`dispatch.changes.say.stale.${note.stale}`) : ''
    return [`${index + 1}. ${where}${stale}`, note.line && `   ${t('dispatch.changes.say.was', { text: clip(note.line.text.trim(), QUOTE_LIMIT) })}`, `   ${t('dispatch.changes.say.note', { text: note.text.trim() })}`].filter(Boolean).join('\n')
  })
  return [t('dispatch.changes.say.head', { n: notes.length }), ...items].join('\n\n')
}
export const notesTooLong = (text: string) => text.length > maxGroupText

/** 提交前检查没过时发回群里的话。检查的输出只带最后一段，保证不超过一句话的上限。 */
export function refusedText(place: Pick<ChangePlace, 'id' | 'main' | 'branch'>, detail: string, t: Text): string {
  const said = placeSaid({ place: place.id, main: place.main, branch: place.branch }, t)
  const room = maxGroupText - t('dispatch.changes.say.refused', { place: said, detail: '' }).length - 1
  const tail = detail.trim(), kept = tail.length > room ? `…${tail.slice(tail.length - room + 1)}` : tail
  return t('dispatch.changes.say.refused', { place: said, detail: kept })
}
