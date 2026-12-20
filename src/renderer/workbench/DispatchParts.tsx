import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { GroupResult, GroupSpeaker } from '../../shared/dispatch.ts'
import { IconDeliverDocMedium, IconLinkOutlineMedium } from '../primitives/icons/index.tsx'
import { MarkdownDelegateProvider } from '../primitives/markdown/MarkdownDelegate.tsx'
import { MarkdownText, type MarkdownLabels } from '../primitives/markdown/MarkdownText.tsx'
import { useForeground } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentInitials } from './monitor/dispatch-view.ts'
import css from './DispatchPage.module.css'

/** 调度页几处共用的小部件：定时取数、头像、状态牌、成果、Markdown。 */

/** 群清单、总看板、今天的小结和某件活的细节多久取一次。 */
export const DISPATCH_REFRESH_MS = 5_000
const markdownLabels: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }

/** 页面打开且窗口在前面时定时取；取失败留着上次的。 */
export function usePolled<T>(read: (() => Promise<T>) | undefined, every: number, initial?: T): [T | undefined, () => void] {
  const [value, setValue] = useState<{ read: typeof read; value: T | undefined }>({ read, value: initial })
  const foreground = useForeground()
  const refresh = useRef(() => {})
  useEffect(() => {
    if (!read || !foreground) return
    let live = true, asked = 0, shown = 0
    // 定时和手动刷新可能重叠，晚到的旧结果不盖掉新的。
    const load = () => { const turn = ++asked; void read().then(next => { if (live && turn > shown) { shown = turn; setValue({ read, value: next }) } }, () => {}) }
    refresh.current = load
    load()
    const timer = setInterval(load, every)
    return () => { live = false; clearInterval(timer); refresh.current = () => {} }
  }, [read, every, foreground])
  return [value.read === read ? value.value : undefined, useCallback(() => refresh.current(), [])]
}

export function Ava({ who, small, t }: { who: GroupSpeaker; small?: boolean; t: WorkbenchText }) {
  return <span className={css.ava} data-agent={who} data-small={small ? '' : undefined} aria-hidden="true">{who === 'me' ? t('dispatch.meShort') : agentInitials[who]}</span>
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
