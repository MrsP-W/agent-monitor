import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from 'react'
import { maxChangeLines, maxCommitText, type ChangeCommit, type ChangeFile, type ChangeLine, type ChangePlace, type ChangesSnapshot, type ChangeText, type CommitResult } from '../../shared/changes.ts'
import { maxGroupText, type DispatchBridge, type GroupChat, type GroupInfo, type GroupSay } from '../../shared/dispatch.ts'
import { languageForPath, useCodeHighlighter, type HighlightSpan } from '../primitives/code-highlighting.ts'
import { IconBranchOutlineMedium, IconChevronLeftOutlineMedium, IconChevronRightOutlineMedium, IconFolderCloseMedium, IconRefreshOutlineMedium } from '../primitives/icons/index.tsx'
import { useForeground } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { fileKey, lineKey, noteFileKey, notesText, notesTooLong, pickedByDefault, pickedPaths, placeTitle, refusedText, settleFiles, settleNotes, splitPath, type ChangeNote } from './monitor/changes-view.ts'
import { clockText, dayText } from './monitor/dispatch-view.ts'
import page from './DispatchPage.module.css'
import css from './DispatchChanges.module.css'

/** 行数超过这么多的文件不上色：一次给几千行分词会让页面顿一下。 */
const HIGHLIGHT_LINES = 1500

/** 正在看的那个文件：commit 不带就是还没提交的。 */
type Picked = { place: string; path: string; commit?: string | undefined }
/** 正在写的那条意见落在哪：file 是整个文件，「note:编号」是已经对不上行的旧意见，其余是 lineKey。 */
type Editing = { file: string; slot: string }

/** 一个群在这一页里记住的东西：换页、切群再回来还停在原处，没发出去的意见不丢。 */
interface Kept {
  /** undefined 还没读到过，null 读不出来。 */
  snapshot: ChangesSnapshot | null | undefined
  picked?: Picked | undefined
  /** 窄窗口里现在看的是清单还是文件。 */
  view: 'list' | 'file'
  /** 每个文件夹里改过勾选的文件；没改过的按默认。 */
  picks: ReadonlyMap<string, ReadonlyMap<string, boolean>>
  /** 每个文件夹里改过的提交说明。 */
  says: ReadonlyMap<string, string>
  /** 展开的提交。 */
  opened: ReadonlySet<string>
  texts: ReadonlyMap<string, ChangeText | null>
  /** 每个文件夹最近一次点提交的结果。 */
  outcomes: ReadonlyMap<string, CommitResult>
  notes: readonly ChangeNote[]
  notesOpen: boolean
  /** 正在提交的文件夹：离开这一页再回来，提交完之前也不能再点。 */
  committing?: string | undefined
  listTop: number
  fileTop: number
  /** 清单和每个文件各自读到第几次：晚到的旧结果不盖掉新的。 */
  turn: number
  turns: Map<string, number>
}
const memory = new Map<string, Kept>()
let serial = 0
function keptOf(key: string): Kept {
  let kept = memory.get(key)
  if (!kept) memory.set(key, kept = { snapshot: undefined, view: 'list', picks: new Map(), says: new Map(), opened: new Set(), texts: new Map(), outcomes: new Map(), notes: [], notesOpen: false, listTop: 0, fileTop: 0, turn: 0, turns: new Map() })
  return kept
}
/** 测试之间清掉记住的看法和意见。 */
export function resetChangesMemory() { memory.clear() }
/** 某个群还没发出去的意见。 */
export const pendingNotes = (key: string): readonly ChangeNote[] => memory.get(key)?.notes ?? []

const stampText = (at: number, now: number, t: WorkbenchText) => { const day = dayText(at, now, t), clock = clockText(at); return day === clock ? clock : `${day} ${clock}` }
const withKey = <K, V>(map: ReadonlyMap<K, V>, key: K, value: V | undefined) => { const next = new Map(map); if (value === undefined) next.delete(key); else next.set(key, value); return next }
const firstFile = (snapshot: ChangesSnapshot): Picked | undefined => {
  // 像存密码的文件不自动打开，免得旁边有人或正在录屏时露出来。
  for (const place of snapshot.places) { const file = place.files.find(item => !item.secret); if (file) return { place: place.id, path: file.path } }
  for (const place of snapshot.places) for (const commit of place.commits) { const file = commit.files.find(item => !item.secret); if (file) return { place: place.id, path: file.path, commit: commit.sha } }
  return undefined
}

export interface DispatchChangesProps {
  group: GroupInfo
  /** 这个群的聊天：看有没有人在干活、现在这件事的目标。 */
  chat: GroupChat | undefined
  bridge: DispatchBridge
  t: WorkbenchText
  now: number
  /** 以「动手做」发到这个群，不动输入框里的草稿；没发出去时返回原因。 */
  onSend: (text: string) => Promise<GroupSay | undefined>
  onBack: () => void
}

/** 看改动：这个项目改了哪些文件、每个文件具体哪几行；在某一行上写意见发回群里改，满意了直接提交。 */
export function DispatchChanges({ group, chat, bridge, t, now, onSend, onBack }: DispatchChangesProps) {
  const key = group.key
  const kept = keptOf(key)
  const [, redraw] = useReducer((count: number) => count + 1, 0)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const update = useCallback((change: (kept: Kept) => void) => { change(kept); redraw() }, [kept])

  const readText = useCallback(async (target: Picked) => {
    const id = fileKey(target.place, target.path, target.commit), mine = (kept.turns.get(id) ?? 0) + 1
    kept.turns.set(id, mine)
    let text: ChangeText | null
    try { text = await bridge.changeText(key, target.place, target.path, target.commit) }
    // 这一次没读成不等于文件不在了：读到过的留着，意见也不标。
    catch { if (kept.turns.get(id) === mine && !kept.texts.has(id)) update(now => { now.texts = withKey(now.texts, id, null) }); return }
    if (kept.turns.get(id) !== mine) return
    update(now => { now.texts = new Map(now.texts).set(id, text); now.notes = settleNotes(now.notes, id, text) })
  }, [bridge, key, kept, update])

  const [reading, setReading] = useState(false)
  const read = useCallback(async () => {
    const mine = ++kept.turn
    setReading(true)
    const next = await bridge.changes(key).catch(() => null)
    if (mine !== kept.turn) return
    if (alive.current) setReading(false)
    update(now => {
      now.snapshot = next
      if (!next) return
      now.notes = settleFiles(now.notes, next)
      // 宽窗口里右边不空着：还没选过就先看第一个文件。
      now.picked ??= firstFile(next)
    })
    if (!next) return
    // 还没提交的内容可能又变了：正在看的和写了意见的重读一遍。提交过的内容不会变，读过就不再读。
    const again = new Map<string, Picked>()
    const want = (target: Picked) => { const id = fileKey(target.place, target.path, target.commit); if (!target.commit || !kept.texts.has(id)) again.set(id, target) }
    if (kept.picked) want(kept.picked)
    for (const note of kept.notes) if (note.stale !== 'file') want({ place: note.place, path: note.path, commit: note.commit?.sha })
    for (const target of again.values()) void readText(target)
  }, [bridge, key, kept, readText, update])

  // 打开时读一次，窗口回到前面再读；不定时读。
  const foreground = useForeground()
  useEffect(() => { if (foreground) void read() }, [foreground, read])
  // 有活做完（正在干的少了一件）再读一次。
  const active = useMemo(() => [...(chat?.runs ?? []).map(run => run.id), ...(chat?.outside ?? []).filter(run => run.state === 'running').map(run => run.id), ...(chat?.claude ? ['claude'] : []), ...(group.busy ? ['busy'] : [])], [chat, group.busy])
  const before = useRef(active)
  useEffect(() => {
    const prior = before.current
    before.current = active
    if (prior.some(id => !active.includes(id))) void read()
  }, [active, read])
  const working = active.length > 0

  const snapshot = kept.snapshot
  const picked = kept.picked
  const pickedKey = picked && fileKey(picked.place, picked.path, picked.commit)
  const pickedPlace = picked && snapshot?.places.find(place => place.id === picked.place)
  const pickedCommit = picked?.commit === undefined ? undefined : pickedPlace?.commits.find(commit => commit.sha === picked.commit)
  const pickedFile = picked && (picked.commit === undefined ? pickedPlace?.files : pickedCommit?.files)?.find(file => file.path === picked.path)

  const listBox = useRef<HTMLDivElement>(null), fileBox = useRef<HTMLDivElement>(null)
  // 再回来时滚回原处。
  useLayoutEffect(() => { if (listBox.current) listBox.current.scrollTop = kept.listTop; if (fileBox.current) fileBox.current.scrollTop = kept.fileTop }, [kept])
  const shownKey = useRef(pickedKey)
  // 换了一个文件从头看；同一个文件刷新时不动。
  useLayoutEffect(() => {
    if (shownKey.current === pickedKey) return
    shownKey.current = pickedKey
    if (fileBox.current) fileBox.current.scrollTop = 0
  }, [pickedKey])

  const [editing, setEditing] = useState<Editing>()
  const pick = useCallback((place: string, path: string, commit?: string) => {
    const target: Picked = { place, path, commit }, id = fileKey(place, path, commit)
    setEditing(undefined)
    update(now => { now.picked = target; now.view = 'file'; now.notesOpen = false })
    if (!commit || !kept.texts.has(id)) void readText(target)
  }, [kept, readText, update])
  const check = useCallback((place: string, path: string, on: boolean) => update(now => { now.picks = new Map(now.picks).set(place, new Map(now.picks.get(place)).set(path, on)) }), [update])
  const toggleCommit = useCallback((id: string) => update(now => { const next = new Set(now.opened); if (!next.delete(id)) next.add(id); now.opened = next }), [update])

  /** 每个文件上有几条意见，清单里标出来。 */
  const noteCounts = useMemo(() => { const counts = new Map<string, number>(); for (const note of kept.notes) counts.set(noteFileKey(note), (counts.get(noteFileKey(note)) ?? 0) + 1); return counts }, [kept.notes])

  // 意见：写、改、删。
  const returnTo = useRef<HTMLElement | null>(null)
  const closeEditor = useCallback(() => {
    setEditing(undefined)
    const target = returnTo.current
    returnTo.current = null
    // 等编辑框收起后再把键盘放回原来那一行。
    queueMicrotask(() => { (target?.isConnected ? target : fileBox.current?.querySelector<HTMLElement>('[data-ln][tabindex="0"]'))?.focus({ preventScroll: true }) })
  }, [])
  const openEditor = useCallback((next: Editing, from: HTMLElement | null) => { returnTo.current = from; setEditing(next) }, [])
  const saveNote = useCallback((target: Editing, line: ChangeLine | undefined, raw: string) => {
    const text = raw.trim()
    update(now => {
      const mine = now.notes.filter(note => noteFileKey(note) === target.file)
      const old = target.slot === 'file' ? mine.find(note => !note.line) : target.slot.startsWith('note:') ? mine.find(note => `note:${note.id}` === target.slot) : mine.find(note => note.line && !note.stale && lineKey(note.line) === target.slot)
      if (old) { now.notes = text ? now.notes.map(note => note === old ? { ...note, text } : note) : now.notes.filter(note => note !== old); return }
      const at = now.picked, place = at && now.snapshot?.places.find(item => item.id === at.place)
      if (!text || target.slot.startsWith('note:') || !at || !place || fileKey(at.place, at.path, at.commit) !== target.file) return
      const commit = at.commit === undefined ? undefined : place.commits.find(item => item.sha === at.commit)
      now.notes = [...now.notes, { id: `n${++serial}`, place: place.id, main: place.main, branch: place.branch, commit: commit && { sha: commit.sha, title: commit.title }, path: at.path, line, text }]
    })
    closeEditor()
  }, [closeEditor, update])
  const removeNote = useCallback((id: string) => { setEditing(undefined); update(now => { now.notes = now.notes.filter(note => note.id !== id) }) }, [update])

  // 发回去改。
  const message = useMemo(() => notesText(kept.notes, t), [kept.notes, t])
  const tooLong = kept.notes.length > 0 && notesTooLong(message)
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState<string>()
  const sendNotes = async () => {
    if (sending || kept.notes.length === 0 || tooLong) return
    const sent = kept.notes
    setSending(true); setSendError(undefined)
    const result = await onSend(message).catch(() => 'failed' as const)
    if (alive.current) setSending(false)
    if (result === 'ok') { update(now => { now.notes = now.notes.filter(note => !sent.includes(note)); now.notesOpen = false }); if (alive.current) onBack(); return }
    if (alive.current) setSendError(t('dispatch.changes.sendKept', { reason: t(`dispatch.say.${result ?? 'failed'}`) }))
  }

  // 提交。
  const goal = chat?.tasks[0]?.goal ?? ''
  const sayOf = (place: ChangePlace) => kept.says.get(place.id) ?? goal
  const commit = async (place: ChangePlace) => {
    const paths = pickedPaths(place, kept.picks.get(place.id)), text = sayOf(place).trim()
    if (kept.committing !== undefined || working || paths.length === 0 || !text) return
    update(now => { now.committing = place.id; now.outcomes = withKey(now.outcomes, place.id, undefined) })
    const result = await bridge.commitChanges(key, place.id, paths, place.stamp, text).catch((): CommitResult => ({ state: 'failed' }))
    update(now => {
      now.committing = undefined
      now.outcomes = withKey(now.outcomes, place.id, result)
      // 提交好了：这个文件夹的勾选和说明回到默认，下一批从头来。
      if (result.state === 'ok') { now.picks = withKey(now.picks, place.id, undefined); now.says = withKey(now.says, place.id, undefined) }
    })
    // 提交好了清单要马上少掉这些文件；中间变过的也马上读回新的，请他再看一眼。
    if (result.state === 'ok' || result.state === 'changed') await read()
  }
  const [fixing, setFixing] = useState<string>()
  const [fixError, setFixError] = useState<{ place: string; text: string }>()
  const fix = async (place: ChangePlace, detail: string) => {
    if (fixing !== undefined) return
    setFixing(place.id); setFixError(undefined)
    const result = await onSend(refusedText(place, detail, t)).catch(() => 'failed' as const)
    if (alive.current) setFixing(undefined)
    if (result === 'ok') { update(now => { now.outcomes = withKey(now.outcomes, place.id, undefined) }); if (alive.current) onBack(); return }
    if (alive.current) setFixError({ place: place.id, text: t(`dispatch.say.${result ?? 'failed'}`) })
  }

  const blank = snapshot ? snapshot.places.every(place => place.files.length === 0 && place.commits.length === 0) : false
  const notes = kept.notes
  const text = pickedKey === undefined ? undefined : kept.texts.get(pickedKey)
  const fileNotes = useMemo(() => pickedKey === undefined ? [] : notes.filter(note => noteFileKey(note) === pickedKey), [notes, pickedKey])
  const whole = fileNotes.find(note => !note.line)
  const wholeButton = useRef<HTMLButtonElement>(null)

  return <section className={`${page.chat} ${css.changes}`} aria-label={t('dispatch.changes')}>
    <header className={page.cHead}>
      <button type="button" className={page.back} data-always="" aria-label={t('dispatch.changes.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.changes.title')}</h2><span className={page.cDir} title={group.dir}>{group.name}</span>
      <span className={css.hSide}>{snapshot && <span className={css.hAt}>{t('dispatch.changes.readAt', { time: clockText(snapshot.at) })}</span>}
        <button type="button" className={`${page.btn} ${css.hBtn}`} data-quiet="" disabled={reading} onClick={() => void read()}><IconRefreshOutlineMedium size={12} />{t(reading && snapshot !== undefined ? 'dispatch.changes.refreshing' : 'dispatch.changes.refresh')}</button></span>
    </header>
    {snapshot === undefined ? <div className={css.fill} role="status"><div className={page.hint}><p>{t('dispatch.changes.loading')}</p></div></div>
      : snapshot === null ? <div className={css.fill} role="alert"><div className={page.hint}><h3>{t('dispatch.changes.failed.title')}</h3><p>{t('dispatch.changes.failed.body')}</p>
        <div className={css.hintAct}><button type="button" className={page.btn} disabled={reading} onClick={() => void read()}>{t('dispatch.changes.retry')}</button></div></div></div>
      : blank ? <div className={css.fill}><div className={page.hint}><h3>{t('dispatch.changes.empty.title')}</h3><p>{t('dispatch.changes.empty.body')}</p></div></div>
      : <div className={css.body} data-view={kept.view}>
        <div ref={listBox} className={css.list} role="region" aria-label={t('dispatch.changes.list')} onScroll={event => { kept.listTop = event.currentTarget.scrollTop }}>
          {snapshot.places.map(place => <Place key={place.id} place={place} picks={kept.picks.get(place.id)} opened={kept.opened} current={picked?.place === place.id ? picked : undefined} counts={noteCounts} now={now} t={t}
            onPick={pick} onCheck={check} onToggle={toggleCommit}
            onCheckAll={on => update(state => { state.picks = new Map(state.picks).set(place.id, new Map(place.files.map(file => [file.path, on ? pickedByDefault(file) || state.picks.get(place.id)?.get(file.path) === true : false]))) })}>
            {place.files.length > 0 && <CommitBox place={place} count={pickedPaths(place, kept.picks.get(place.id)).length} say={sayOf(place)} working={working} committing={kept.committing} outcome={kept.outcomes.get(place.id)}
              fixing={fixing === place.id} fixError={fixError?.place === place.id ? fixError.text : undefined} t={t}
              onSay={value => update(state => { state.says = new Map(state.says).set(place.id, value) })} onCommit={() => void commit(place)} onFix={detail => void fix(place, detail)} />}
          </Place>)}
        </div>
        <div className={css.file}>
          {picked && pickedKey !== undefined ? <>
            <header className={css.fHead}>
              <button type="button" className={`${page.more} ${css.toList}`} onClick={() => update(state => { state.view = 'list' })}><IconChevronLeftOutlineMedium size={10} />{t('dispatch.changes.toList')}</button>
              <div className={css.fTitle}><h3>{pickedFile && <Kind kind={pickedFile.kind} t={t} />}<span>{splitPath(picked.path).name}</span>{pickedFile && <Counts file={pickedFile} t={t} />}</h3>
                <p>{[splitPath(picked.path).dir, pickedPlace && placeTitle(pickedPlace, t).title, pickedCommit ? t('dispatch.changes.in.commit', { title: pickedCommit.title }) : t('dispatch.changes.in.open')].filter(Boolean).join(' · ')}</p>
                {pickedFile?.from && <p>{t('dispatch.changes.from', { from: pickedFile.from })}</p>}</div>
              {text !== null && pickedPlace && <button ref={wholeButton} type="button" className={`${page.btn} ${css.hBtn}`} data-quiet="" disabled={whole !== undefined || (editing?.file === pickedKey && editing.slot === 'file')}
                onClick={event => openEditor({ file: pickedKey, slot: 'file' }, event.currentTarget)}>{t('dispatch.changes.note.file')}</button>}
            </header>
            <div ref={fileBox} className={css.fBody} role="region" aria-label={t('dispatch.changes.text')} tabIndex={-1} onScroll={event => { kept.fileTop = event.currentTarget.scrollTop }}>
              <Diff key={pickedKey} id={pickedKey} path={picked.path} text={text} notes={fileNotes} editing={editing?.file === pickedKey ? editing.slot : undefined} t={t}
                onEdit={openEditor} onSave={saveNote} onRemove={removeNote} onCancel={closeEditor} />
            </div>
          </> : <p className={css.state}>{t('dispatch.changes.pickFile')}</p>}
        </div>
      </div>}
    {kept.notesOpen && notes.length > 0 && <ul className={css.pile} aria-label={t('dispatch.changes.notes', { n: notes.length })}>{notes.map(note => <li key={note.id}>
      <button type="button" className={css.pWhere} aria-label={t('dispatch.changes.note.open', { path: note.path })} onClick={() => pick(note.place, note.path, note.commit?.sha)}>
        <b>{splitPath(note.path).name}</b><span>{whereText(note, t)}</span>{note.stale && <span className={page.tag} data-s="stopped">{t(`dispatch.changes.note.stale.${note.stale}`)}</span>}</button>
      <p>{note.text}</p>
      <button type="button" className={page.more} aria-label={t('dispatch.changes.note.removeLabel', { text: note.text })} onClick={() => removeNote(note.id)}>{t('dispatch.changes.note.remove')}</button>
    </li>)}</ul>}
    {(tooLong || sendError) && <p className={css.sendAlert} role="alert">{tooLong ? t('dispatch.changes.tooLong', { n: message.length, max: maxGroupText }) : sendError}</p>}
    {(notes.length > 0 || (snapshot && !blank)) && <footer className={css.foot}>
      {notes.length > 0 ? <button type="button" className={`${page.btn} ${css.hBtn}`} data-quiet="" aria-expanded={kept.notesOpen} onClick={() => update(state => { state.notesOpen = !state.notesOpen })}>{t('dispatch.changes.notes', { n: notes.length })}</button>
        : <span className={css.fHint}>{t('dispatch.changes.note.none')}</span>}
      <button type="button" className={`${page.btn} ${css.send}`} data-solid="" disabled={notes.length === 0 || tooLong || sending} onClick={() => void sendNotes()}>{t(sending ? 'dispatch.changes.sending' : 'dispatch.changes.send')}</button>
    </footer>}
  </section>
}

/** 意见落在哪：「第 12 行」「删掉的第 8 行」「整个文件」。 */
const whereText = (note: Pick<ChangeNote, 'line'>, t: WorkbenchText) => !note.line ? t('dispatch.changes.note.whole') : note.line.kind === 'removed' ? t('dispatch.changes.note.atOld', { n: note.line.was }) : t('dispatch.changes.note.at', { n: note.line.now })

/** 新增、修改、删除、改名：写成字，不只靠颜色。 */
function Kind({ kind, t }: { kind: ChangeFile['kind']; t: WorkbenchText }) { return <span className={css.fKind} data-kind={kind}>{t(`dispatch.changes.kind.${kind}`)}</span> }
/** 加减行数：带加号减号，读屏读成一句话。 */
function Counts({ file, t }: { file: Pick<ChangeFile, 'added' | 'removed'>; t: WorkbenchText }) {
  if (file.added === undefined && file.removed === undefined) return null
  const added = file.added ?? 0, removed = file.removed ?? 0
  if (added === 0 && removed === 0) return null
  return <span className={css.fNum} role="img" aria-label={t('dispatch.changes.lines', { added, removed })}>{added > 0 && <span data-s="add">+{added}</span>}{removed > 0 && <span data-s="del">−{removed}</span>}</span>
}

type RowActions = { onPick: (place: string, path: string, commit?: string) => void; onCheck: (place: string, path: string, on: boolean) => void }

/** 清单里的一个文件。几百行一起画，所以只收简单的值，没变就不重画。 */
const FileRow = memo(function FileRow({ place, file, commit, current, checked, notes, why, t, onPick, onCheck }: {
  place: string; file: ChangeFile; commit?: string | undefined; current: boolean
  /** 能勾选的（还没提交的）才有。 */
  checked?: boolean | undefined; notes: number
  /** 像存密码的文件：为什么默认不勾的那句说明的 id。 */
  why?: string | undefined; t: WorkbenchText
} & RowActions) {
  const { name, dir } = splitPath(file.path)
  return <li className={css.fItem}>
    {checked !== undefined && <input type="checkbox" checked={checked} aria-label={t('dispatch.changes.commit.pick', { path: file.path })} aria-describedby={file.secret ? why : undefined} onChange={event => onCheck(place, file.path, event.target.checked)} />}
    <button type="button" className={css.fRow} aria-current={current ? 'true' : undefined} title={file.from ? `${file.from} → ${file.path}` : file.path} onClick={() => onPick(place, file.path, commit)}>
      <Kind kind={file.kind} t={t} />
      <span className={css.fName}><b>{name}</b><small>{file.from ? t('dispatch.changes.from', { from: file.from }) : dir}</small></span>
      <span className={css.fSide}>{file.secret && <span className={css.fSecret}>{t('dispatch.changes.commit.secret')}</span>}
        {notes > 0 && <span className={page.count} role="img" aria-label={t('dispatch.changes.notes', { n: notes })}>{notes}</span>}<Counts file={file} t={t} /></span>
    </button>
  </li>
})

/** 一个文件夹：先是还没提交的文件和提交框，再是已经提交的各次提交。 */
function Place({ place, picks, opened, current, counts, now, t, children, onPick, onCheck, onCheckAll, onToggle }: {
  place: ChangePlace; picks: ReadonlyMap<string, boolean> | undefined; opened: ReadonlySet<string>
  /** 正在看的文件在这个文件夹里时才有。 */
  current: Picked | undefined; counts: ReadonlyMap<string, number>; now: number; t: WorkbenchText
  /** 提交框。 */
  children: ReactNode
  onCheckAll: (on: boolean) => void; onToggle: (id: string) => void
} & RowActions) {
  const name = placeTitle(place, t), why = useId()
  const plain = place.files.filter(file => !file.secret), on = plain.filter(file => picks?.get(file.path) ?? true).length
  const secret = place.files.some(file => file.secret)
  const all = useRef<HTMLInputElement>(null)
  const full = plain.length > 0 && on === plain.length
  useEffect(() => { if (all.current) all.current.indeterminate = on > 0 && !full }, [on, full])
  return <section className={css.place} aria-label={name.side ? `${name.title} ${name.side}` : name.title}>
    <h3 className={css.pHead} title={place.id}>{place.main ? <IconFolderCloseMedium size={14} /> : <IconBranchOutlineMedium size={14} />}{name.title}{name.side && <span>{name.side}</span>}</h3>
    <h4 className={css.sub}>{t('dispatch.changes.open')}<b>{place.total ?? place.files.length}</b>
      {place.files.length > 0 && <label className={css.all}><input ref={all} type="checkbox" checked={full} onChange={event => onCheckAll(event.target.checked)} />{t('dispatch.changes.commit.all')}</label>}</h4>
    {place.files.length === 0 ? <p className={css.none}>{t('dispatch.changes.open.none')}</p> : <>
      {secret && <p id={why} className={css.secretWhy}>{t('dispatch.changes.commit.secretWhy')}</p>}
      <ul className={css.files}>{place.files.map(file => <FileRow key={file.path} place={place.id} file={file} current={current !== undefined && current.commit === undefined && current.path === file.path}
        checked={picks?.get(file.path) ?? pickedByDefault(file)} notes={counts.get(fileKey(place.id, file.path)) ?? 0} why={why} t={t} onPick={onPick} onCheck={onCheck} />)}</ul>
      {place.total !== undefined && place.total > place.files.length && <p className={css.more} role="note">{t('dispatch.changes.more', { total: place.total, n: place.files.length })}{t('dispatch.changes.commit.partial')}</p>}
      {children}
    </>}
    {place.commits.length > 0 && <>
      <h4 className={css.sub}>{t('dispatch.changes.done')}<b>{place.commits.length}</b></h4>
      <ul className={css.commits}>{place.commits.map(commit => <Commit key={commit.sha} place={place.id} commit={commit} shown={opened.has(`${place.id}\n${commit.sha}`)} current={current?.commit === commit.sha ? current.path : undefined}
        counts={counts} now={now} t={t} onPick={onPick} onCheck={onCheck} onToggle={onToggle} />)}</ul>
    </>}
  </section>
}

/** 一次提交：标题、时间、几个文件，点开看文件。 */
function Commit({ place, commit, shown, current, counts, now, t, onPick, onCheck, onToggle }: { place: string; commit: ChangeCommit; shown: boolean; current: string | undefined; counts: ReadonlyMap<string, number>; now: number; t: WorkbenchText; onToggle: (id: string) => void } & RowActions) {
  return <li data-open={shown ? '' : undefined}>
    <button type="button" className={css.cmt} aria-expanded={shown} title={commit.title} onClick={() => onToggle(`${place}\n${commit.sha}`)}>
      <IconChevronRightOutlineMedium size={10} /><strong>{commit.title}</strong><time>{stampText(commit.at, now, t)}</time>
      <small>{t('dispatch.changes.files', { n: commit.files.length })}</small>
    </button>
    {shown && <ul className={css.files} data-plain="">{commit.files.map(file => <FileRow key={file.path} place={place} file={file} commit={commit.sha} current={current === file.path}
      notes={counts.get(fileKey(place, file.path, commit.sha)) ?? 0} t={t} onPick={onPick} onCheck={onCheck} />)}</ul>}
  </li>
}

/** 提交框：一句说明和「提交」。点了直接提交，不再确认；每种结果一句大白话。 */
function CommitBox({ place, count, say, working, committing, outcome, fixing, fixError, t, onSay, onCommit, onFix }: {
  place: ChangePlace; count: number; say: string; working: boolean
  /** 正在提交的文件夹；别的文件夹这时也先不能点。 */
  committing: string | undefined; outcome: CommitResult | undefined; fixing: boolean; fixError: string | undefined; t: WorkbenchText
  onSay: (text: string) => void; onCommit: () => void; onFix: (detail: string) => void
}) {
  const why = useId()
  const mine = committing === place.id
  const reason = working ? t('dispatch.changes.commit.working') : count === 0 ? t('dispatch.changes.commit.noFiles') : !say.trim() ? t('dispatch.changes.commit.noText') : undefined
  return <div className={css.commit}>
    <textarea rows={2} maxLength={maxCommitText} aria-label={t('dispatch.changes.commit.label')} placeholder={t('dispatch.changes.commit.placeholder')} value={say} disabled={mine} onChange={event => onSay(event.target.value)} />
    <div className={css.cRow}>
      <button type="button" className={page.btn} data-solid="" disabled={committing !== undefined || reason !== undefined} aria-describedby={why} onClick={onCommit}>{mine ? t('dispatch.changes.commit.going') : t('dispatch.changes.commit.go', { n: count })}</button>
      <span id={why} className={css.cWhy} data-s={working ? 'wait' : undefined}>{reason ?? t('dispatch.changes.commit.local')}</span>
    </div>
    {outcome && !mine && <div className={css.cOut} data-s={outcome.state} role={outcome.state === 'ok' ? 'status' : 'alert'}>
      <p>{t(`dispatch.changes.commit.${outcome.state}`)}</p>
      {outcome.state === 'refused' && <>
        <pre tabIndex={0}>{outcome.detail}</pre>
        <div className={css.cRow}><button type="button" className={page.btn} disabled={fixing} onClick={() => onFix(outcome.detail)}>{t(fixing ? 'dispatch.changes.sending' : 'dispatch.changes.commit.fix')}</button>{fixError && <span className={css.cWhy} data-s="bad">{fixError}</span>}</div>
      </>}
    </div>}
  </div>
}

/** 写意见的小框：回车记下，Shift 加回车换行，Esc 取消。 */
function NoteEditor({ initial, label, t, onSave, onCancel }: { initial: string; label: string; t: WorkbenchText; onSave: (text: string) => void; onCancel: () => void }) {
  const [text, setText] = useState(initial)
  const box = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { const input = box.current; if (!input) return; input.focus({ preventScroll: true }); input.setSelectionRange(input.value.length, input.value.length) }, [])
  const keydown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // 中文输入法选词时的回车只是上屏。
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    // 这一下 Esc 只收起编辑框，不让外面跟着退回群聊。
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onCancel() }
    else if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); if (text.trim() || initial) onSave(text) }
  }
  return <form className={css.editor} onSubmit={event => { event.preventDefault(); if (text.trim() || initial) onSave(text) }}>
    <textarea ref={box} rows={2} aria-label={label} placeholder={t('dispatch.changes.note.placeholder')} value={text} onChange={event => setText(event.target.value)} onKeyDown={keydown} />
    <div><button type="submit" className={page.btn} data-solid="" disabled={!text.trim() && !initial}>{t('dispatch.changes.note.save')}</button>
      <button type="button" className={page.btn} data-quiet="" onClick={onCancel}>{t('dispatch.changes.note.cancel')}</button></div>
  </form>
}

/** 记下的一条意见：原话，可改可删。 */
function NoteCard({ note, quote, t, onEdit, onRemove }: { note: ChangeNote; quote?: boolean; t: WorkbenchText; onEdit: (from: HTMLElement) => void; onRemove: () => void }) {
  return <div className={css.note} data-stale={note.stale ? '' : undefined} data-note={note.id}>
    <span className={css.nTag}>{note.stale ? t(`dispatch.changes.note.stale.${note.stale}`) : quote ? whereText(note, t) : t('dispatch.changes.note.label')}</span>
    <div>{quote && note.line && <code className={css.nQuote} title={note.line.text}>{note.line.text.trim()}</code>}<p>{note.text}</p></div>
    <span className={css.nAct}><button type="button" className={page.more} aria-label={t('dispatch.changes.note.editLabel', { text: note.text })} onClick={event => onEdit(event.currentTarget)}>{t('dispatch.changes.note.edit')}</button>
      <button type="button" className={page.more} aria-label={t('dispatch.changes.note.removeLabel', { text: note.text })} onClick={onRemove}>{t('dispatch.changes.note.remove')}</button></span>
  </div>
}

type LineActions = { onPickLine: (index: number, from: HTMLElement | null) => void; onFocusLine: (index: number) => void }
const signs = { added: '+', removed: '−', same: '' } as const

/** 一行改动：两个行号、加减号、原文。点行号或原文都能写意见；几千行一起画，没变就不重画。 */
const Line = memo(function Line({ line, index, spans, tab, noted, t, onPickLine, onFocusLine }: { line: ChangeLine; index: number; spans: readonly HighlightSpan[] | undefined; tab: boolean; noted: boolean; t: WorkbenchText } & LineActions) {
  const where = t(`dispatch.changes.line.${line.kind}`, { n: line.kind === 'removed' ? line.was : line.now })
  const button = useRef<HTMLButtonElement>(null)
  return <div className={css.ln} data-kind={line.kind} data-noted={noted ? '' : undefined}>
    <button ref={button} type="button" className={css.lnPick} data-ln={index} tabIndex={tab ? 0 : -1} aria-label={t('dispatch.changes.line.write', { where, text: line.text.trim() })}
      onFocus={() => onFocusLine(index)} onClick={event => onPickLine(index, event.currentTarget)}>
      <span>{line.was ?? ''}</span><span>{line.now ?? ''}</span><b>{signs[line.kind]}</b>
    </button>
    {/* 拖着选字想复制时不算点。 */}
    <code className={css.lnText} onClick={() => { if (window.getSelection()?.isCollapsed !== false) onPickLine(index, button.current) }}>{spans ? spans.map((span, at) => <span key={at} style={span.style}>{span.text}</span>) : line.text}</code>
  </div>
})

/** 一个文件的具体改动，连同写在上面的意见。 */
const Diff = memo(function Diff({ id, path, text, notes, editing, t, onEdit, onSave, onRemove, onCancel }: {
  id: string; path: string
  /** undefined 还在读，null 文件已经不在改动里。 */
  text: ChangeText | null | undefined; notes: readonly ChangeNote[]
  /** 正在写的那条意见落在哪。 */
  editing: string | undefined; t: WorkbenchText
  onEdit: (editing: Editing, from: HTMLElement | null) => void; onSave: (editing: Editing, line: ChangeLine | undefined, text: string) => void; onRemove: (id: string) => void; onCancel: () => void
}) {
  const highlight = useCodeHighlighter(languageForPath(path))
  const rows = useMemo(() => text?.hunks.flat() ?? [], [text])
  /** 行号列按最大的行号留宽，几万行的文件行号也不挤在一起。 */
  const digits = useMemo(() => Math.max(3, String(rows.reduce((most, line) => Math.max(most, line.was ?? 0, line.now ?? 0), 0)).length), [rows])
  /** 每段各自上色：段和段之间省略了内容，连起来分词会串。 */
  const colors = useMemo(() => {
    if (!text || rows.length > HIGHLIGHT_LINES) return undefined
    const all: (readonly HighlightSpan[] | undefined)[] = []
    for (const hunk of text.hunks) {
      const spans = highlight(hunk.map(line => line.text).join('\n'))
      for (let index = 0; index < hunk.length; index++) all.push(spans?.length === hunk.length ? spans[index] : undefined)
    }
    return all
  }, [text, rows, highlight])
  /** 对得上行的意见按行找；对不上的和对整个文件说的排在最上面。 */
  const byLine = useMemo(() => new Map(notes.filter(note => note.line && !note.stale).map(note => [lineKey(note.line!), note])), [notes])
  const loose = useMemo(() => notes.filter(note => !note.line || note.stale), [notes])
  // 整段改动只占一个 Tab 位，上下键换行。
  const [cursor, setCursor] = useState(0)
  const pickLine = useCallback((index: number, from: HTMLElement | null) => { const line = rows[index]; if (line) onEdit({ file: id, slot: lineKey(line) }, from) }, [rows, id, onEdit])
  const keydown = (event: KeyboardEvent<HTMLDivElement>) => {
    const from = (event.target as HTMLElement).dataset.ln
    if (from === undefined || (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')) return
    const next = event.currentTarget.querySelector<HTMLElement>(`[data-ln="${Number(from) + (event.key === 'ArrowDown' ? 1 : -1)}"]`)
    if (!next) return
    event.preventDefault()
    next.focus()
  }
  const editor = (slot: string, line: ChangeLine | undefined, old: ChangeNote | undefined) => <div className={css.under}><NoteEditor initial={old?.text ?? ''} label={t('dispatch.changes.note.label')} t={t}
    onSave={value => onSave({ file: id, slot }, line, value)} onCancel={onCancel} /></div>

  if (text === undefined) return <p className={css.state} role="status">{t('dispatch.changes.text.loading')}</p>
  const whole = loose.find(note => !note.line)
  let index = 0
  return <>
    {(loose.length > 0 || editing === 'file') && <div className={css.loose}>
      {editing === 'file' && !whole && editor('file', undefined, undefined)}
      {loose.map(note => { const slot = note.line ? `note:${note.id}` : 'file'; return editing === slot ? <div key={note.id}>{editor(slot, note.line, note)}</div>
        : <NoteCard key={note.id} note={note} quote t={t} onEdit={from => onEdit({ file: id, slot }, from)} onRemove={() => onRemove(note.id)} /> })}
    </div>}
    {text === null ? <p className={css.state}>{t('dispatch.changes.text.gone')}</p>
      : text.state === 'binary' || text.state === 'large' ? <p className={css.state}>{t(`dispatch.changes.text.${text.state}`)}</p>
      : rows.length === 0 ? <p className={css.state}>{t('dispatch.changes.text.same')}</p>
      : <div className={css.diff} style={{ '--ln': `${digits}ch` } as CSSProperties} onKeyDown={keydown}>
        {text.hunks.map((hunk, at) => <div key={at} className={css.hunk}>
          {at > 0 && <p className={css.gap}><span aria-hidden="true">⋯</span>{t('dispatch.changes.gap')}</p>}
          {hunk.map(line => {
            const mine = index++, slot = lineKey(line), note = byLine.get(slot)
            return <div key={mine}>
              <Line line={line} index={mine} spans={colors?.[mine]} tab={mine === cursor} noted={note !== undefined} t={t} onPickLine={pickLine} onFocusLine={setCursor} />
              {editing === slot ? editor(slot, line, note) : note && <div className={css.under}><NoteCard note={note} t={t} onEdit={from => onEdit({ file: id, slot }, from)} onRemove={() => onRemove(note.id)} /></div>}
            </div>
          })}
        </div>)}
        {text.state === 'cut' && <p className={css.cut} role="note">{t('dispatch.changes.text.cut', { n: maxChangeLines })}</p>}
      </div>}
  </>
})
