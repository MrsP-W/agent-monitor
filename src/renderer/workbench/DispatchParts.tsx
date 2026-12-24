import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { DispatchBridge, GroupResult, GroupSpeaker } from '../../shared/dispatch.ts'
import { IconDeliverDocMedium, IconLinkOutlineMedium } from '../primitives/icons/index.tsx'
import { MarkdownDelegateProvider } from '../primitives/markdown/MarkdownDelegate.tsx'
import { MarkdownText, type MarkdownLabels } from '../primitives/markdown/MarkdownText.tsx'
import { useForeground, useVisible } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentInitials, spanText } from './monitor/dispatch-view.ts'
import css from './DispatchPage.module.css'

/** 调度页几处共用的小部件：定时取数、头像、状态牌、成果、Markdown。 */

/** 群清单、总看板、今天的小结和某件活的细节多久取一次。 */
export const DISPATCH_REFRESH_MS = 5_000
const markdownLabels: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }

/** 窗口看得见但不在前面时，有活在跑才隔这么久取一次，补上后台漏说的。 */
export const SIDE_REFRESH_MS = 10_000
/** 后台说某个群变了，这么久内再说的合成一次取。 */
export const GROUP_CHANGED_MS = 150

/** 跟着后台说的「哪个群变了」取：working 是现在有没有活在跑，of 是只管哪些群，不写就都管。 */
export interface Follow { on: NonNullable<DispatchBridge['onGroupChanged']>; working: () => boolean; of?: (key: string) => boolean }
/** 取一次；only 有值就只取这几个群的。 */
type Load = (only?: ReadonlySet<string>) => void

/**
 * 什么时候取。窗口在前面：马上取一次，再按 every 定时取。看得见但不在前面：后台会说哪个群变了（follow）才取，有活在跑另外定时补。看不见就全停。
 * begin 每次重新开始时叫一次，交回怎么取、怎么收尾。返回手动刷新。
 */
function usePace(begin: (() => { load: Load; end: () => void }) | undefined, every: number, follow: Follow | undefined): () => void {
  const foreground = useForeground(), visible = useVisible()
  const pace = foreground ? 'front' : visible && follow ? 'side' : undefined
  const refresh = useRef(() => {})
  useEffect(() => {
    if (!begin || !pace) return
    const { load, end } = begin()
    refresh.current = () => load()
    load()
    const timer = setInterval(() => { if (pace === 'front' || follow?.working()) load() }, pace === 'front' ? every : SIDE_REFRESH_MS)
    const told = new Set<string>()
    let wait: ReturnType<typeof setTimeout> | undefined
    const off = follow?.on(key => {
      if (follow.of && !follow.of(key)) return
      told.add(key)
      wait ??= setTimeout(() => { wait = undefined; const only = new Set(told); told.clear(); load(only) }, GROUP_CHANGED_MS)
    })
    return () => { end(); off?.(); clearInterval(timer); clearTimeout(wait); refresh.current = () => {} }
  }, [begin, every, pace, follow])
  return useCallback(() => refresh.current(), [])
}

/** 按 usePace 的节奏取一样东西；取失败留着上次的。 */
export function usePolled<T>(read: (() => Promise<T>) | undefined, every: number, initial?: T, follow?: Follow): [T | undefined, () => void] {
  const [value, setValue] = useState<{ read: typeof read; value: T | undefined }>({ read, value: initial })
  const begin = useMemo(() => read && (() => {
    let live = true, asked = 0, shown = 0
    // 定时和手动刷新可能重叠，晚到的旧结果不盖掉新的。
    const load = () => { const turn = ++asked; void read().then(next => { if (live && turn > shown) { shown = turn; setValue({ read, value: next }) } }, () => {}) }
    return { load, end: () => { live = false } }
  }), [read])
  const refresh = usePace(begin, every, follow)
  return [value.read === read ? value.value : undefined, refresh]
}

/**
 * 同时取几段对话：各取各的，一段慢或取不到不挡别的。once 里的取到一次就不再定时取（已收尾的事不会再变）。
 * 返回每段最近一次的结果，null 是读不到；还没回来的不在里面。换了 read 从头取。
 */
export function usePolledEach<T>(read: (key: string) => Promise<T>, keys: readonly string[], once: readonly string[], every: number, follow?: Follow): [ReadonlyMap<string, T | null>, () => void] {
  const [got, setGot] = useState<{ read: typeof read; map: ReadonlyMap<string, T | null> }>({ read, map: new Map() })
  // 文件夹名能带换行，不能直接拼成一串来比。
  const all = JSON.stringify(keys), fixed = JSON.stringify(once)
  const begin = useCallback(() => {
    const still = JSON.parse(fixed) as string[], list = [...JSON.parse(all) as string[], ...still]
    let live = true
    const asked = new Map<string, number>(), shown = new Map<string, number>(), done = new Set<string>()
    const put = (key: string, turn: number, value: T | null, failed: boolean) => {
      if (!live || turn <= (shown.get(key) ?? 0)) return
      shown.set(key, turn)
      if (value !== null && still.includes(key)) done.add(key)
      setGot(now => { const map = new Map(now.read === read ? now.map : []); if (!failed || !map.has(key)) map.set(key, value); return { read, map } })
    }
    const load: Load = only => { for (const key of list) if (!done.has(key) && (!only || only.has(key))) { const turn = (asked.get(key) ?? 0) + 1; asked.set(key, turn); void read(key).then(value => put(key, turn, value, false), () => put(key, turn, null, true)) } }
    return { load, end: () => { live = false } }
  }, [read, all, fixed])
  const refresh = usePace(begin, every, follow)
  return [got.read === read ? got.map : EMPTY, refresh]
}
const EMPTY: ReadonlyMap<string, never> = new Map<string, never>()

export function Ava({ who, small, t }: { who: GroupSpeaker; small?: boolean; t: WorkbenchText }) {
  return <span className={css.ava} data-agent={who} data-small={small ? '' : undefined} aria-hidden="true">{who === 'me' ? t('dispatch.meShort') : agentInitials[who]}</span>
}
/** 同一步做了这么久，才在后面写已经多久。 */
const STEP_AGE_MS = 10_000
/** 这一步已经多久。每秒只更新这几个字，不带着整页重画；窗口看不见时停下。 */
export function StepAge({ at, t }: { at: number; t: WorkbenchText }) {
  const foreground = useForeground(), visible = useVisible(), running = foreground || visible
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!running) return
    const tick = () => setNow(Date.now())
    tick()
    const timer = setInterval(tick, 1_000)
    return () => clearInterval(timer)
  }, [at, running])
  const age = now - at
  return age < STEP_AGE_MS ? null : <span>{t('dispatch.now.since', { span: age < 60_000 ? t('dispatch.time.seconds', { s: Math.floor(age / 1000) }) : spanText(age, t) })}</span>
}
export function Tag({ s, children }: { s: string; children: ReactNode }) { return <span className={css.tag} data-s={s}>{children}</span> }

/** 群里的话、任务和回报是 Markdown 纯文本。外层不给打开链接的能力，链接和图片都只当文字显示。 */
export function Markdown({ text }: { text: string }) {
  return <MarkdownDelegateProvider><div className={css.md}><MarkdownText text={text} labels={markdownLabels} variant="compact" omitHtml readOnly /></div></MarkdownDelegateProvider>
}


/** 成果：一个一小块，点了打开。 */
export function Results({ results, onOpen, t }: { results: readonly Pick<GroupResult, 'name' | 'kind'>[]; onOpen: (index: number) => void; t: WorkbenchText }) {
  return <ul className={css.results} aria-label={t('dispatch.results')}>{results.map((result, index) => <li key={index}>
    <button type="button" className={css.result} aria-label={t('dispatch.result.open', { name: result.name })} title={result.name} onClick={() => onOpen(index)}>
      {result.kind === 'link' ? <IconLinkOutlineMedium size={14} /> : <IconDeliverDocMedium size={14} />}<span>{result.name}</span></button></li>)}</ul>
}
