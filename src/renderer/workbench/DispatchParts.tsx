import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { deepEqual } from '../../shared/cosmokit/types.ts'
import type { GroupSpeaker } from '../../shared/dispatch.ts'
import { MarkdownDelegateProvider, useMarkdownDelegate } from '../primitives/markdown/MarkdownDelegate.tsx'
import { MarkdownText, type MarkdownLabels } from '../primitives/markdown/MarkdownText.tsx'
import { useForeground, useVisible } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentInitials, spanText } from './monitor/dispatch-view.ts'
import css from './DispatchPage.module.css'

/** 调度页几处共用的小部件：定时取数、头像、状态牌、Markdown。 */

/** 平时靠后台推送刷新。隔这么久再取一次，只为补上漏掉的推送。 */
export const DISPATCH_REFRESH_MS = 15_000
const markdownLabels: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }

/** 后台说某个群变了，这么久内再说的合成一次取。 */
export const GROUP_CHANGED_MS = 150

/** 跟着后台说的「哪个群变了」取：working 是现在有没有活在跑，of 是只管哪些群，不写就都管。 */
export interface Follow { on: (listener: (key: string) => void) => () => void; of?: (key: string) => boolean }
/** 取一次；only 有值就只取这几个群的。 */
type Load = (only?: ReadonlySet<string>) => void

/**
 * 什么时候取。窗口看得见（不在前面也算）就马上取一次，后台说哪个群变了（follow）再取，另外按 every 定时补。看不见就全停。
 * begin 每次重新开始时叫一次，交回怎么取、怎么收尾。返回手动刷新。
 */
function usePace(begin: (() => { load: Load; end: () => void }) | undefined, every: number, follow: Follow | undefined): () => void {
  const foreground = useForeground(), visible = useVisible()
  const shown = foreground || visible
  const refresh = useRef(() => {})
  useEffect(() => {
    if (!begin || !shown) return
    const { load, end } = begin()
    refresh.current = () => load()
    load()
    const timer = setInterval(() => load(), every)
    const told = new Set<string>()
    let wait: ReturnType<typeof setTimeout> | undefined
    const off = follow?.on(key => {
      if (follow.of && !follow.of(key)) return
      told.add(key)
      wait ??= setTimeout(() => { wait = undefined; const only = new Set(told); told.clear(); load(only) }, GROUP_CHANGED_MS)
    })
    return () => { end(); off?.(); clearInterval(timer); clearTimeout(wait); refresh.current = () => {} }
  }, [begin, every, shown, follow])
  return useCallback(() => refresh.current(), [])
}

// 群清单最外层的 at 只表示取数时刻，条目上的时间则会显示在界面上。
export function sameDispatchData(previous: unknown, next: unknown) {
  if (next && typeof next === 'object' && 'rooms' in next && previous && typeof previous === 'object' && 'rooms' in previous) {
    return deepEqual({ ...previous, at: 0 }, { ...next, at: 0 }, true)
  }
  return deepEqual(previous, next, true)
}

/** 按 usePace 的节奏取一样东西；取失败留着上次的。 */
export function usePolled<T>(read: (() => Promise<T>) | undefined, every: number, initial?: T, follow?: Follow): [T | undefined, () => void] {
  const [value, setValue] = useState<{ read: typeof read; value: T | undefined }>({ read, value: initial })
  const begin = useMemo(() => read && (() => {
    let live = true, asked = 0, shown = 0
    // 定时和手动刷新可能重叠，晚到的旧结果不盖掉新的。
    const load = () => {
      const turn = ++asked
      void read().then(next => {
        if (!live || turn <= shown) return
        shown = turn
        setValue(old => old.read === read && sameDispatchData(old.value, next) ? old : { read, value: next })
      }, () => {})
    }
    return { load, end: () => { live = false } }
  }), [read])
  const refresh = usePace(begin, every, follow)
  return [value.read === read ? value.value : undefined, refresh]
}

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

/** 群里的话、任务和回报是 Markdown 纯文本。外层不给打开链接的能力，链接和图片都只当文字显示；links 是网页链接可以点开，用系统浏览器打开，夹着的网页标记照字面显示，不丢内容。 */
export function Markdown({ text, links = false }: { text: string; links?: boolean }) {
  const { openExternalLink } = useMarkdownDelegate()
  return <MarkdownDelegateProvider openExternalLink={links ? openExternalLink : undefined}><div className={css.md}><MarkdownText text={text} labels={markdownLabels} variant="compact" omitHtml={!links} readOnly /></div></MarkdownDelegateProvider>
}
