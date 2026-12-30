import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import type { MonitorSnapshot } from './monitor/model.ts'
import { useMinuteValue } from './monitor/minute.ts'
import { leave } from '../motion.ts'
import css from './WorkbenchShell.module.css'

import type { ExplainRequest, ExplainResult } from '../../main/ipc.ts'
export type { ExplainRequest, ExplainResult } from '../../main/ipc.ts'
/** 主进程提供的解读入口；界面自己不联网。 */
export type ExplainBridge = (request: ExplainRequest) => Promise<ExplainResult>
/** 允许项目解读时，敏感目录会收到单独的提示。 */
export type AllowProject = (cwd: string) => Promise<'ok' | 'sensitive' | 'project' | 'error'>

type Entry = ({ state: 'loading' } | ({ state: 'done' } & ExplainResult)) & { signature: string; request: ExplainRequest }
type Explainer = {
  entries: ReadonlyMap<string, Entry>
  /** 只在用户点击时调用。同一个 key 和 signature 已有结果或正在解读时不再调用；失败的可以再点重试。 */
  ask(key: string, request: ExplainRequest, signature: string): void
  allow: AllowProject
  openSettings(): void
  conversations: MonitorSnapshot['conversations']
}
const ExplainContext = createContext<Explainer | undefined>(undefined)

/** 当前子树是否挂载了解读能力；有能力但缺工作目录时，运行行会给出简短原因而不是悄悄隐藏按钮。 */
export function useHasExplain(): boolean {
  return useContext(ExplainContext) !== undefined
}

/**
 * @param props - 主进程的解读入口、允许项目解读和跳到设置页的动作。没有解读入口时，子树里不出现解读按钮。
 * @returns 让卡片和运行行共用同一份解读结果的上下文。
 */
export function ExplainProvider({ explain, allow, openSettings, conversations, enabled, projects, sensitiveWords, children }: {
  explain: ExplainBridge | undefined; allow: AllowProject; openSettings: () => void
  conversations: MonitorSnapshot['conversations']; enabled: boolean | undefined
  projects: readonly string[] | undefined; sensitiveWords: readonly string[] | undefined; children: ReactNode
}) {
  const store = useRef(new Map<string, Entry>())
  const [entries, setEntries] = useState<ReadonlyMap<string, Entry>>(store.current)
  const priorPolicy = useRef({ enabled, projects, sensitiveWords })
  useLayoutEffect(() => {
    const prior = priorPolicy.current
    const previousWords = new Set(prior.sensitiveWords?.map(word => word.toLowerCase()))
    if ((prior.enabled && !enabled) || prior.projects?.some(project => !projects?.includes(project)) ||
      sensitiveWords?.some(word => !previousWords.has(word.toLowerCase()))) {
      // 收紧策略后，已展开和进行中的解读都须重新经过主进程检查。
      store.current.clear()
      setEntries(new Map())
    }
    priorPolicy.current = { enabled, projects, sensitiveWords }
  }, [enabled, projects, sensitiveWords])
  const ask = useCallback((key: string, request: ExplainRequest, signature: string) => {
    if (!explain) return
    const current = store.current.get(key)
    if (current && current.signature === signature && (current.state === 'loading' || current.ok)) return
    const put = (entry: Entry) => { store.current.set(key, entry); setEntries(new Map(store.current)) }
    const pending: Entry = { state: 'loading', signature, request }
    put(pending)
    void explain(request).catch((): ExplainResult => ({ ok: false, reason: 'invalid' })).then((result) => {
      if (store.current.get(key) === pending) put({ state: 'done', signature, request, ...result })
    })
  }, [explain])
  const value = useMemo(() => explain && { entries, ask, allow, openSettings, conversations }, [explain, entries, ask, allow, openSettings, conversations])
  return <ExplainContext.Provider value={value}>{children}</ExplainContext.Provider>
}

function Result({ entry, retry, retryAllowed, explainer, t }: { entry: Entry; retry: () => void; retryAllowed: () => void; explainer: Explainer; t: WorkbenchText }) {
  const [denied, setDenied] = useState<'sensitive' | 'project' | 'error'>()
  const [allowing, setAllowing] = useState(false)
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  if (entry.state === 'loading') return <p className={css.explainResult} role="status">{t('explain.loading')}</p>
  if (entry.ok) return <p className={css.explainResult} role="status" data-explain="text">{entry.text}</p>
  const allow = async () => {
    setAllowing(true)
    const outcome = await explainer.allow(entry.request.cwd)
    if (!mounted.current) return
    setAllowing(false)
    if (outcome === 'ok') retryAllowed()
    else setDenied(outcome)
  }
  const cwd = entry.request.cwd
  const home = document.documentElement.dataset.home
  const project = home && (cwd === home || cwd.startsWith(home + '/')) ? '~' + cwd.slice(home.length) : cwd
  return <p className={css.explainResult} role="alert" data-explain="failed">
    <span>{denied === 'sensitive' ? t('explain.allowDenied') : denied === 'project' ? t('explain.projectUnavailable') : denied === 'error' ? t('monitor.settingsError') : t(`explain.fail.${entry.reason}`)}</span>
    {(['off', 'sensitive', 'ownKey', 'harnessKey', 'keyRejected'].includes(entry.reason) || denied === 'sensitive') && <button type="button" className={css.explainButton} onClick={explainer.openSettings}>{t('explain.openSettings')}</button>}
    {['network', 'timeout', 'busy', 'invalid', 'keyChanged'].includes(entry.reason) && <button type="button" className={css.explainButton} onClick={retry}>{t('model.retry')}</button>}
    {entry.reason === 'project' && denied !== 'sensitive' && denied !== 'project' && entry.request.cwd !== '' && <><bdi title={cwd}>{project}</bdi> <button type="button" className={css.explainButton} disabled={allowing} onClick={() => void allow()}>{t('explain.allow')}</button></>}
  </p>
}

function ActivityProgress({ lastActivityAt, idleMinutes, changed, refresh, t }: { lastActivityAt: number; idleMinutes: number; changed: boolean; refresh(): void; t: WorkbenchText }) {
  const minutes = useMinuteValue(Date.now(), at => lastActivityAt > 0 ? Math.max(0, Math.floor((at - lastActivityAt) / 60_000)) : 0)
  if (!changed && minutes === idleMinutes) return null
  return <p className={css.explainResult}>{t('explain.progress')} <button type="button" className={css.explainButton} onClick={refresh}>{t('explain.refresh')}</button></p>
}

export function useExplain(key: string | undefined, build: (conversations: MonitorSnapshot['conversations']) => {request: ExplainRequest; lastActivityAt?: number}, t: WorkbenchText) {
  const explainer = useContext(ExplainContext)
  const [opened, setOpened] = useState<string>()
  if (!explainer || key === undefined) return undefined
  const entry = explainer.entries.get(key)
  const snapshot = build(explainer.conversations)
  if (!snapshot.request.cwd.trim()) return undefined
  const prepare = ({request, lastActivityAt}: typeof snapshot) => {
    return { request, signature: JSON.stringify([key, request, lastActivityAt]), lastActivityAt }
  }
  const ask = () => {
    const { request, signature } = prepare(build(explainer.conversations))
    setOpened(signature)
    explainer.ask(key, request, signature)
  }
  const current = opened !== undefined && opened === entry?.signature ? prepare(snapshot) : undefined
  const changed = current !== undefined && current.signature !== opened
  const open = !!current && current.request.cwd === entry?.request.cwd && (!changed || current.request.kind === 'activity')
  const resultState = entry?.state === 'done' && !entry.ok ? entry.reason : entry?.state
  return { open, toggle: (event: MouseEvent<HTMLElement>) => {
    // 上一次的影子还没播完又点，先拿走，不叠两份。
    for (const result of event.currentTarget.parentElement!.querySelectorAll<HTMLElement>(`:scope > .${css.explainResult}`)) { if (result.inert) result.remove(); else if (open) leave(result, 'fold') }
    if (!open) { ask(); return }
    setOpened(undefined)
  }, panel: open && entry ? <>
    <Result key={resultState === 'project' ? entry.signature : resultState} entry={entry} retry={ask} retryAllowed={() => explainer.ask(key, entry.request, entry.signature)} explainer={explainer} t={t} />
    {current.request.kind === 'activity' && current.lastActivityAt !== undefined && entry.state === 'done' && entry.ok && <ActivityProgress lastActivityAt={current.lastActivityAt} idleMinutes={current.request.parts.idleMinutes} changed={changed} refresh={ask} t={t} />}
  </> : null }
}
