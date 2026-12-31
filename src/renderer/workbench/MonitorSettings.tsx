import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import type { ExplainKeyArgs, ExplainKeyResult, ExplainKeyStatus } from '../../main/ipc.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { useForeground } from './foreground.ts'
import { mainSessionCounts, type MonitorAgent, type MonitorSession, type MonitorSnapshot, type MonitorSourceHealth, type MonitorSourceStatus } from './monitor/model.ts'
import { useMarkdownDelegate } from '../primitives/markdown/MarkdownDelegate.tsx'
import { roleIds, type DispatchBridge, type RolesSnapshot } from '../../shared/dispatch.ts'
import { modelName } from './monitor/dispatch-view.ts'
import { effortText } from './DispatchRoles.tsx'
import { sourcesNow, watchSources } from './monitor/sources.ts'
import { crossfade, useSlide } from '../motion.ts'
import { isEscape } from './monitor/keys.ts'
import css from './WorkbenchShell.module.css'

/** 三家助手的顺序。筛选、用量、调度中心、项目用量和设置都按它排，同一屏里不出现两种次序。 */
export const dispatchSources = ['codex', 'antigravity', 'claude'] as const
type MonitorSwitch = MonitorAgent | 'error' | 'approval' | 'keepInTray'
/** 「帮我解读」的开关、已允许解读的项目、敏感词和本月用量。 */
export type ExplainSettings = { readonly enabled: boolean; readonly projects: readonly string[]; readonly sensitiveWords: readonly string[]
  readonly monthTokens: number; readonly monthLimit: number; readonly month: string }
type MonitorOption = 'quota' | 'done' | 'openAtLogin' | 'float'
/** openAtLogin 以系统登录项的状态为准，needs-approval 表示还要在系统设置里允许。 */
type MonitorOptions = { readonly float?: boolean; readonly quota: boolean; readonly done: boolean; readonly openAtLogin: 'on' | 'off' | 'needs-approval' }
type Settings = { readonly options?: MonitorOptions; readonly explain?: ExplainSettings; readonly invalidCodexHomes?: readonly string[]; readonly extraCodexHomes?: readonly string[]; readonly version: string; readonly disabled: readonly MonitorSwitch[]; readonly settingsFileDamaged?: boolean }

/** The standalone bridge returns the persisted values after each successful change. */
export interface MonitorSettingsBridge {
  /** @returns The host version and saved switches. */
  get(): Promise<Settings>
  addCodexHome?(): Promise<Settings>
  removeCodexHome?(path: string): Promise<Settings>
  explainKey?(...args: ExplainKeyArgs): Promise<ExplainKeyResult>
  setExplain?(enabled: boolean): Promise<Settings>
  /** 主进程检查目录是否存在并检测敏感信息。 */
  addExplainProject?(cwd: string): Promise<Settings | { readonly ok: false; readonly reason: 'sensitive' | 'project' }>
  removeExplainProject?(cwd: string): Promise<Settings>
  addExplainWord?(word: string): Promise<Settings>
  removeExplainWord?(word: string): Promise<Settings>
  /**
   * @param key - Switch to update.
   * @param enabled - Whether the corresponding behavior is active.
   * @returns The host version and switches after the write.
   */
  set(key: MonitorSwitch, enabled: boolean): Promise<Settings>
  setOption?(name: MonitorOption, enabled: boolean): Promise<Settings>
}

/**
 * @param agent - Product that wrote the session.
 * @returns The localized product name key.
 */
export function agentKey(agent: MonitorAgent) {
  if (agent === 'codex') return 'monitor.codex'
  if (agent === 'claude') return 'monitor.claude'
  return 'monitor.ag'
}

/**
 * @param status - Most recent source scan status.
 * @returns The status label on the settings page.
 */
function sourceStatusKey(status: MonitorSourceStatus | undefined) {
  if (status === 'error') return 'monitor.sourceError'
  if (status === 'missing') return 'monitor.sourceMissing'
  if (status === 'ok') return 'monitor.sourceHealthy'
  return 'monitor.sourceUnchecked'
}

type Theme = 'system' | 'night' | 'day'
const RELEASES_URL = 'https://github.com/MrsP-W/agent-monitor/releases/latest'
const noSwitches: readonly MonitorSwitch[] = []

/**
 * @param bridge - The standalone host's limited preference operations.
 * @returns The selected and resolved theme, plus the host-confirmed monitor switches.
 */
export function useMonitorSettings(bridge?: MonitorSettingsBridge) {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      const saved = localStorage.getItem('dsh-monitor-theme')
      return saved === 'system' || saved === 'night' ? saved : 'day'
    } catch (_error) { return 'day' }
  })
  const media = useMemo(() => theme === 'system' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined, [theme])
  const subscribe = useCallback((change: () => void) => {
    media?.addEventListener('change', change)
    return () => media?.removeEventListener('change', change)
  }, [media])
  const isNight = () => media?.matches ?? theme === 'night'
  const night = useSyncExternalStore(subscribe, isNight, isNight)
  const chooseTheme = (value: Theme) => {
    crossfade(() => setTheme(value))
    try { localStorage.setItem('dsh-monitor-theme', value) }
    catch (_error) { /* Storage can be unavailable in an embedded document. */ }
  }
  const [settings, setSettings] = useState<Settings>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<'read' | 'save'>()
  const live = useRef<MonitorSettingsBridge>()
  const refresh = useCallback(async () => {
    if (!bridge) return
    try {
      const value = await bridge.get()
      if (live.current === bridge) { setSettings(value); setError(undefined) }
    } catch { if (live.current === bridge) setError('read') }
  }, [bridge])
  useEffect(() => {
    live.current = bridge
    void refresh()
    window.addEventListener('monitor-settings-changed', refresh)
    return () => { live.current = undefined; window.removeEventListener('monitor-settings-changed', refresh) }
  }, [bridge, refresh])
  // 去系统设置里批准登录项后切回来，状态要跟上。
  const pendingLogin = settings?.options?.openAtLogin === 'needs-approval'
  // 浮标也能在它自己和菜单栏上关，切回窗口时开关要跟上。
  const recheck = pendingLogin || settings?.options?.float !== undefined
  useEffect(() => {
    if (!recheck) return
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [recheck, refresh])
  /** 返回有没有存上，没存上时界面留着刚填的内容。 */
  const save = async (pending: Promise<Settings> | undefined): Promise<boolean> => {
    if (!pending) return false
    setSaving(true)
    try {
      setSettings(await pending)
      setError(undefined)
      return true
    } catch { setError('save'); return false }
    finally { setSaving(false) }
  }
  const change = (key: MonitorSwitch, enabled: boolean) => save(bridge?.set(key, enabled))
  const changeOption = (name: MonitorOption, enabled: boolean) => save(bridge?.setOption?.(name, enabled))
  const addHome = () => save(bridge?.addCodexHome?.())
  const removeHome = (path: string) => save(bridge?.removeCodexHome?.(path))
  const allowProject = async (cwd: string): Promise<'ok' | 'sensitive' | 'project' | 'error'> => {
    if (!bridge?.addExplainProject) return 'error'
    try {
      const result = await bridge.addExplainProject(cwd)
      if ('reason' in result) return result.reason
      setSettings(result)
      return 'ok'
    } catch { return 'error' }
  }
  const explain = settings?.explain && {
    ...settings.explain,
    manageKey: bridge?.explainKey,
    setEnabled: (enabled: boolean) => save(bridge?.setExplain?.(enabled)),
    removeProject: (cwd: string) => save(bridge?.removeExplainProject?.(cwd)),
    addWord: (word: string) => save(bridge?.addExplainWord?.(word)),
    removeWord: (word: string) => save(bridge?.removeExplainWord?.(word)),
  }
  return { explain, allowProject, invalidHomes: settings?.invalidCodexHomes, extraHomes: settings?.extraCodexHomes, addHome, removeHome, theme, night, chooseTheme, version: settings?.version, disabled: settings?.disabled ?? noSwitches,
    busy: !settings || saving, settingsFileDamaged: settings?.settingsFileDamaged, error, refresh, change, options: settings?.options, changeOption }
}

type Preferences = ReturnType<typeof useMonitorSettings>

function ToggleSwitch({ checked, disabled, label, onChange, t }: {
  checked: boolean; disabled: boolean; label: string; onChange: (checked: boolean) => void; t: WorkbenchText
}) {
  return <>
    <input className={css.settingSwitch} type="checkbox" role="switch" aria-label={label}
      checked={checked} disabled={disabled}
      onChange={event => onChange(event.target.checked)} />
    <span className={css.settingSwitchState} data-on={checked ? '' : undefined} data-disabled={disabled ? '' : undefined} aria-hidden="true">
      {t(checked ? 'monitor.switch.on' : 'monitor.switch.off')}
    </span>
  </>
}

function Switch({ name, label, preferences, t }: { name: MonitorSwitch; label: string; preferences: Preferences; t: WorkbenchText }) {
  return <ToggleSwitch label={label} checked={!preferences.disabled.includes(name)} disabled={preferences.busy} t={t}
    onChange={checked => { void preferences.change(name, checked) }} />
}

function OptionRow({ name, t, preferences }: { name: MonitorOption; t: WorkbenchText; preferences: Preferences }) {
  const value = preferences.options?.[name]
  if (value === undefined) return null
  const label = t(`monitor.option.${name}`)
  const checked = value !== false && value !== 'off'
  return <><label className={css.settingRow}>
    <ToggleSwitch label={label} checked={checked} disabled={preferences.busy} t={t}
      onChange={next => { void preferences.changeOption(name, next) }} />
    <span>{label}<small>{t(`monitor.option.${name}.help`)}</small></span>
  </label>
  {value === 'needs-approval' && <p className={css.settingsNote} data-switch-note="" role="status">{t('monitor.option.needsApproval')}</p>}</>
}

function NotifyRow({ name, t, preferences, help }: { name: 'error' | 'approval' | 'keepInTray'; t: WorkbenchText; preferences: Preferences; help?: ReactNode }) {
  const label = t(`monitor.notify.${name}`)
  return <label className={css.settingRow}><Switch name={name} preferences={preferences} label={label} t={t} /><span>{label}{help}</span></label>
}

/** 已允许解读的项目只显示最后一级文件夹名；重名时补上级文件夹名直到能区分。 */
export function allowedProjectLabels(paths: readonly string[]): ReadonlyMap<string, string> {
  const partsOf = (path: string) => path.split('/').filter(Boolean)
  const tail = (path: string, depth: number) => {
    const parts = partsOf(path)
    return parts.length ? parts.slice(-depth).join('/') : path
  }
  const labels = new Map<string, string>()
  const depths = new Map(paths.map(path => [path, 1]))
  let changed = true
  while (changed) {
    changed = false
    const counts = new Map<string, number>()
    for (const path of paths) {
      const label = tail(path, depths.get(path)!)
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    for (const path of paths) {
      const depth = depths.get(path)!
      const label = tail(path, depth)
      if ((counts.get(label) ?? 0) > 1 && depth < partsOf(path).length) {
        depths.set(path, depth + 1)
        changed = true
      }
    }
  }
  for (const path of paths) labels.set(path, tail(path, depths.get(path)!))
  return labels
}

/**
 * The one theme control, shared by the header and the settings page.
 * @param props - Translator and the theme preference.
 * @returns Day, night and follow-system choices, in that order.
 */
export function ThemeSwitch({ t, preferences }: { t: WorkbenchText; preferences: Pick<Preferences, 'theme' | 'chooseTheme'> }) {
  const group = useSlide<HTMLDivElement>('[aria-pressed="true"]')
  return <div ref={group} className={css.themeSeg} role="group" aria-label={t('monitor.theme')}>
    {(['day', 'night', 'system'] as const).map(value => <button key={value} type="button" className={css.themeButton}
      aria-pressed={preferences.theme === value} onClick={() => preferences.chooseTheme(value)}>{t(`monitor.${value}`)}</button>)}
  </div>
}

/** 一万为单位，最多一位小数：12000 写成 1.2，2000000 写成 200。 */
const inWan = (tokens: number) => tokens > 0 && tokens < 1000 ? '<0.1' : String(Math.round(tokens / 1000) / 10)

function ExplainKeySettings({ t, manage }: { t: WorkbenchText; manage: NonNullable<MonitorSettingsBridge['explainKey']> }) {
  const [status, setStatus] = useState<ExplainKeyStatus>()
  const [error, setError] = useState<'invalidKey' | 'keySettings'>()
  const [busy, setBusy] = useState(true)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [removing, setRemoving] = useState(false)
  const apply = useCallback((result: ExplainKeyResult) => {
    setBusy(false)
    if (!result.ok) { setError(result.reason); return }
    setStatus(result.status)
    setError(undefined)
    setEditing(false)
    setRemoving(false)
    setDraft('')
  }, [])
  useEffect(() => {
    let active = true
    void manage().then(result => { if (active) apply(result) }, () => {
      if (active) apply({ ok: false, reason: 'keySettings' })
    })
    return () => { active = false }
  }, [manage, apply])
  async function update(...args: ExplainKeyArgs) {
    setBusy(true)
    try { apply(await manage(...args)) }
    catch { apply({ ok: false, reason: 'keySettings' }) }
  }
  function changeDraft(value: string) {
    setDraft(value)
    if (error === 'invalidKey') setError(undefined)
  }
  return <div className={css.settingsBlock}>
    <h4>{t('explain.keySource')}</h4>
    {status && <>
      <div role="radiogroup" aria-label={t('explain.keySource')}>
        {(['own', 'harness'] as const).filter(source => source === 'own' || status.harnessInstalled || status.source === 'harness').map(source =>
          <label className={css.settingRow} key={source}>
            <input type="radio" name="explain-key-source" checked={status.source === source} disabled={busy || (source === 'harness' && !status.harnessInstalled)}
              onChange={() => void update('select', source)} />
            <span>{t(`explain.keyOption.${source}`)}</span>
          </label>)}
      </div>
      {status.source === 'own' && <>
        {status.ownSaved && !editing ? <div className={css.settingRow}>
          <span>{t('model.saved')}</span>
          <button className={css.settingsButton} type="button" disabled={busy} onClick={() => { changeDraft(''); setEditing(true) }}>{t('explain.replaceKey')}</button>
        </div> : <form className={css.settingRow} onSubmit={event => { event.preventDefault(); if (!busy && draft.trim()) void update('save', draft) }}>
          <input className={css.settingsInput} type="password" autoComplete="new-password" spellCheck={false} aria-label={t('explain.keyOption.own')}
            placeholder={t('explain.keyPlaceholder')} value={draft} disabled={busy} onChange={event => changeDraft(event.target.value)} />
          <button className={css.settingsButton} type="submit" disabled={busy || !draft.trim()}>{t('model.save')}</button>
          {editing && <button className={css.settingsButton} type="button" disabled={busy} onClick={() => { changeDraft(''); setEditing(false); setRemoving(false) }}>{t('model.cancel')}</button>}
        </form>}
        {status.ownSaved && editing && (removing ? <div className={css.settingRow} role="group" aria-label={t('explain.deleteAsk')} onKeyDown={event => { if (isEscape(event)) setRemoving(false) }}>
          <span>{t('explain.deleteAsk')}</span>
          <span className={css.settingActions}>
            <button className={css.settingsButton} type="button" autoFocus disabled={busy} onClick={() => setRemoving(false)}>{t('explain.deleteNo')}</button>
            <button className={css.settingsButton} type="button" disabled={busy} onClick={() => void update('delete')}>{t('explain.deleteYes')}</button>
          </span>
        </div> : <button className={css.settingsButton} type="button" disabled={busy} onClick={() => setRemoving(true)}>{t('explain.deleteKey')}</button>)}
        <p className={css.settingsNote}>{t('explain.keyStorage')}</p>
      </>}
      <p className={css.settingsNote} role="status">{status.readable ? t(`explain.usingKey.${status.source}`)
        : status.source === 'harness' ? t('explain.harnessKeyUnavailable')
        : t(status.ownSaved ? 'explain.ownKeyUnreadable' : 'explain.ownKeyMissing')}</p>
      {status.harnessInstalled && !status.readable && <p className={css.settingsNote}>{t('explain.onlySelectedKey')}</p>}
    </>}
    {error && <p role="alert">{t(`explain.${error}`)} {!status &&
      <button className={css.settingsButton} type="button" disabled={busy} onClick={() => void update()}>{t('model.retry')}</button>}</p>}
  </div>
}

function ExplainSettingsGroup({ t, preferences }: { t: WorkbenchText; preferences: Preferences }) {
  const [word, setWord] = useState('')
  const explain = preferences.explain
  const projectLabels = useMemo(() => allowedProjectLabels(explain?.projects ?? []), [explain?.projects])
  if (!explain) return null
  const duplicate = explain.sensitiveWords.some(item => item.toLowerCase() === word.trim().toLowerCase())
  const addWord = async (event: FormEvent) => {
    event.preventDefault()
    const value = word.trim()
    if (!value || duplicate) return
    if (await explain.addWord(value)) setWord('')
  }
  return <section className={css.settingsGroup} data-column="explain" aria-label={t('explain.title')}>
    <h3>{t('explain.title')}</h3>
    <label className={css.settingRow}>
      <ToggleSwitch label={t('explain.title')} checked={explain.enabled} disabled={preferences.busy} t={t}
        onChange={checked => { void explain.setEnabled(checked) }} />
      <span>{t('explain.enable')}<small>{t('explain.help')}</small></span>
    </label>
    <details className={css.settingsDetail} data-switch-note="">
      <summary>{t('explain.helpMore')}</summary>
      <p>{t('explain.helpDetail')}</p>
    </details>
    {explain.manageKey && <ExplainKeySettings t={t} manage={explain.manageKey} />}
    <div className={css.settingsBlock}>
      <h4>{t('explain.projects')}</h4>
      {explain.projects.length === 0 && <p className={css.settingsNote}>{t('explain.noProjects')}</p>}
      {explain.projects.length > 0 && <div className={css.settingsCompactList}>{explain.projects.map(path => {
        const label = projectLabels.get(path) ?? path
        return <div className={css.settingRow} key={path}>
          <span className={css.settingsPath} title={path}>{label}</span>
          <button type="button" className={css.settingsButton} disabled={preferences.busy} aria-label={`${t('explain.remove')} ${label}`} onClick={() => void explain.removeProject(path)}>{t('explain.remove')}</button>
        </div>
      })}</div>}
    </div>
    <div className={css.settingsBlock}>
      <h4>{t('explain.words')}</h4>
      <p className={css.settingsNote}>{t('explain.wordsHelp')}</p>
      {explain.sensitiveWords.length > 0 && <div className={css.settingsTagList}>{explain.sensitiveWords.map(item => <span className={css.settingsTag} key={item}>
        <span className={css.settingsPath}>{item}</span>
        <button type="button" className={css.settingsButton} disabled={preferences.busy} aria-label={`${t('explain.remove')} ${item}`} onClick={() => void explain.removeWord(item)}>{t('explain.remove')}</button>
      </span>)}</div>}
      <form className={css.settingRow} onSubmit={event => void addWord(event)}>
        <input className={css.settingsInput} type="text" aria-label={t('explain.wordInput')} placeholder={t('explain.wordPlaceholder')} value={word} disabled={preferences.busy} onChange={event => setWord(event.target.value)} />
        <button type="submit" className={css.settingsButton} disabled={preferences.busy || duplicate || word.trim() === ''}>{t('explain.addWord')}</button>
      </form>
      {duplicate && <p role="status">{t('explain.duplicate')}</p>}
    </div>
    <div className={css.settingRow}><span>{t('explain.usage')}<small>{t('explain.usageHelp')}</small></span>
      <span title={t('monitor.usageTokensHelp')} aria-label={`${t('explain.usageValue', { used: inWan(explain.monthTokens), limit: inWan(explain.monthLimit) })}（${t('monitor.usageTokensHelp')}）`}>{t('explain.usageValue', { used: inWan(explain.monthTokens), limit: inWan(explain.monthLimit) })}</span></div>
  </section>
}

/** 每类活现在用哪个模型、思考多深。先把几类活列出来，模型读到了再填，免得下面的卡片跟着跳。这台电脑没有派活脚本时整段不出现。 */
function RolesGroup({ read, onOpen, t }: { read: DispatchBridge['roles']; onOpen: () => void; t: WorkbenchText }) {
  const [snapshot, setSnapshot] = useState<RolesSnapshot | null | 'failed'>()
  const [turn, setTurn] = useState(0)
  const ask = useRef(read)
  // 开关就在同一页上：开了关了哪一家，跟着重读。
  const sources = useSyncExternalStore(watchSources, sourcesNow)
  useEffect(() => {
    let active = true
    void ask.current().catch(() => 'failed' as const).then(value => { if (active) setSnapshot(value) })
    return () => { active = false }
  }, [sources, turn])
  if (snapshot === null) return null
  return <section className={css.settingsGroup} data-column="roles" aria-label={t('monitor.defaultRoles')}>
    <h3>{t('monitor.defaultRoles')}</h3>
    <div className={css.settingRow}><span>{t('monitor.defaultRoles.help')}</span>
      <button type="button" className={css.settingsButton} data-default-roles="" aria-label={t('monitor.defaultRoles.openLabel')} onClick={onOpen}>{t('monitor.defaultRoles.open')}</button></div>
    {snapshot === 'failed' ? <div className={css.settingRow}><small role="status">{t('monitor.defaultRoles.unread')}</small>
      <button type="button" className={css.settingsButton} onClick={() => setTurn(turn + 1)}>{t('model.retry')}</button></div>
    : <ul className={css.settingsFacts} aria-label={t('monitor.defaultRoles')}>{roleIds.flatMap(id => {
      if (id === 'claude-lead') return []
      const role = snapshot?.roles.find(item => item.id === id)
      if (snapshot && !role) return []
      return <li key={id} data-role={id}><span>{t(`dispatch.role.${id}.name`)}</span>
        {role ? <span className={css.sourceLabel} data-agent={role.agent}><b>{snapshot?.models[role.agent].find(item => item.id === role.model)?.name ?? modelName(role.model)}</b></span> : <span>…</span>}
        <span>{role && snapshot?.off?.includes(role.agent) ? t('monitor.defaultRoles.off') : role?.missing ? t('monitor.defaultRoles.missing') : role?.effort ? t('monitor.defaultRoles.effort', { effort: effortText(role.effort, t) }) : ''}</span></li>
    })}</ul>}
  </section>
}

const noSubscription = () => () => {}
const noSuccessTime = () => undefined

function SourceCheckTime({ clock, time, t, hideWhenNever }: { clock: MonitorSourceHealth['lastSuccess']; time: (at: number) => string; t: WorkbenchText; hideWhenNever?: boolean }) {
  const foreground = useForeground()
  const at = useSyncExternalStore(foreground && clock ? clock.subscribe : noSubscription, clock?.getState ?? noSuccessTime)
  if (at === undefined) return hideWhenNever ? null : <>{' · '}{t('monitor.sourceNeverChecked')}</>
  return <>{' · '}{t('monitor.sourceChecked', { time: time(at) })}</>
}

/** 一个来源：开关、检查结果、会话数和最近的记录。进程清单放在开关那一行外面，展开它不会碰到开关。 */
function SourceRow({ agent, count, health, processes, time, t, preferences }: {
  agent: MonitorAgent; count: number; health: MonitorSourceHealth | undefined; processes: MonitorSnapshot['processes']
  time: (at: number) => string; t: WorkbenchText; preferences: Preferences
}) {
  const last = health?.lastActivity ?? 0
  // 有额外的 Codex 目录要重新选择时先写明，是哪一个在下面的目录清单里。
  const reselect = agent === 'codex' && !!preferences.invalidHomes?.length
  return <div className={css.sourceRow} data-source={agent}>
    <label className={css.settingRow}>
      <Switch name={agent} preferences={preferences} label={t('monitor.showAgent', { agent: t(agentKey(agent)) })} t={t} />
      <span><span className={css.sourceLabel} data-agent={agent}><b>{t(agentKey(agent))}</b></span>
        <small><span className={css.sourceState} data-status={reselect ? 'error' : health?.status ?? 'unchecked'}>{t(reselect ? 'monitor.sourceReselect' : sourceStatusKey(health?.status))}</span>
          {' · '}{count === 0 ? t('monitor.sourceNoSessions') : t('monitor.sourceCount', { count })}
          {' · '}{last > 0 ? t('monitor.sourceLast', { time: time(last) }) : t('monitor.sourceNoActivity')}
          <SourceCheckTime clock={health?.lastSuccess} time={time} t={t} hideWhenNever={!reselect && health?.status === 'ok'} /></small></span>
    </label>
    {processes == null ? <p className={css.settingsNote}>{t('monitor.processUnavailable')}</p>
      : processes[agent].length > 0 && <details className={css.sourceProcesses}>
        <summary>{t('monitor.processCount', { count: processes[agent].length })}</summary>
        <ul>{processes[agent].map(process => <li key={process.pid}>{t('monitor.process', { id: process.pid })} · {t(process.kind === 'desktop' ? 'monitor.processDesktop' : process.kind === 'cli' ? 'monitor.processCli' : 'monitor.processAgent')}</li>)}</ul>
      </details>}
  </div>
}

/**
 * @param props - Unfiltered local source facts, saved settings and the host's model settings group.
 * @returns The standalone settings page.
 */
export function MonitorSettings({ t, preferences, sessions, health, processes, time, widgetUpdatedAt, now, autoloopConfigured, defaultRoles, children, backups }: {
  t: WorkbenchText; preferences: Preferences; sessions: readonly MonitorSession[]; health: MonitorSnapshot['health']; processes: MonitorSnapshot['processes']
  /** 当天只写几点几分，更早的带上日期。 */
  time: (at: number) => string
  widgetUpdatedAt: number | undefined; now: number; autoloopConfigured: boolean
  /** 默认分工：读现在的、打开去改；本机不能派活时不给，这一组不出现。 */
  defaultRoles?: { read: DispatchBridge['roles']; onOpen: () => void } | undefined
  /** 「记录备份」；后台没有这项能力时不带，这一块和提醒的说明都不出现。 */
  backups?: ReactNode; children: ReactNode
}) {
  const { openExternalLink } = useMarkdownDelegate()
  const counts = useMemo(() => mainSessionCounts(sessions), [sessions])
  return <section className={css.monitorSettings} data-page="" data-monitor-region="settings">
    {preferences.settingsFileDamaged && <p role="status">{t('monitor.settingsFileDamaged')}</p>}
    {preferences.error && <p role="alert">{t('monitor.settingsError')}{preferences.error === 'read' &&
      <> <button type="button" className={css.settingsButton} onClick={() => void preferences.refresh()}>{t('model.retry')}</button></>}</p>}
    <div className={css.settingsColumns}>
    <section className={css.settingsGroup}>
      <h3>{t('monitor.appearance')}</h3>
      <div className={css.settingRow}>
        <span>{t('monitor.theme')}</span>
        <ThemeSwitch t={t} preferences={preferences} />
      </div>
    </section>
    <section className={css.settingsGroup}>
      <h3>{t('monitor.notifications')}</h3>
      <NotifyRow name="error" t={t} preferences={preferences} />
      <NotifyRow name="approval" t={t} preferences={preferences} help={backups && <small>{t('project.remind.approval')}</small>} />
      <OptionRow name="quota" t={t} preferences={preferences} />
      <OptionRow name="done" t={t} preferences={preferences} />
    </section>
    <section className={css.settingsGroup}>
      <h3>{t('monitor.startup')}</h3>
      <OptionRow name="openAtLogin" t={t} preferences={preferences} />
      <NotifyRow name="keepInTray" t={t} preferences={preferences} />
      <OptionRow name="float" t={t} preferences={preferences} />
    </section>
    {backups}
    <section className={css.settingsGroup} data-column="sources">
      <h3>{t('monitor.dataSources')}</h3>
      <p className={css.settingsNote}>{t('monitor.sourcesNote')}{autoloopConfigured && t('monitor.sourcesHubNote')}</p>
      {dispatchSources.map(agent => <SourceRow key={agent} agent={agent} count={counts[agent]}
        health={health?.[agent]} processes={processes} time={time} t={t} preferences={preferences} />)}
      {preferences.extraHomes && <div className={css.settingsBlock}>
        <h4>额外的 Codex 记录目录</h4>
        {preferences.extraHomes.length > 0 && <div className={css.settingsCompactList}>{preferences.extraHomes.map(path => <div className={css.settingRow} key={path}>
          <span className={css.settingsPath}>{path}{preferences.invalidHomes?.includes(path) && <small>目录已变更或不可用，请重新选择</small>}</span>
          <button type="button" className={css.settingsButton} disabled={preferences.busy} onClick={() => void preferences.removeHome(path)}>移除</button>
        </div>)}</div>}
        <div className={css.settingRow}>
          <button type="button" className={css.settingsButton} disabled={preferences.busy} onClick={() => void preferences.addHome()}>添加目录…</button>
        </div>
      </div>}
      <div className={css.settingRow}><span>{t('monitor.widgetSource')}<small>
        {widgetUpdatedAt === undefined ? t('monitor.noUpdate') : t('monitor.lastUpdated', { time: time(widgetUpdatedAt) })}
        {widgetUpdatedAt !== undefined && now - widgetUpdatedAt > 300_000 && ` · ${t('monitor.olderThanFive')}`}
      </small></span></div>
    </section>
    {defaultRoles && <RolesGroup read={defaultRoles.read} onOpen={defaultRoles.onOpen} t={t} />}
    <ExplainSettingsGroup t={t} preferences={preferences} />
    {children}
    <section className={css.settingsGroup}>
      <h3>{t('monitor.about')}</h3>
      <div className={css.settingRow}><span>{t('monitor.version')}<small>{preferences.version ?? '—'}</small></span>
        {openExternalLink && <button type="button" className={css.settingsButton} onClick={() => void openExternalLink(RELEASES_URL)}>{t('monitor.releases')}</button>}</div>
      <div className={css.settingRow}><small>{t('monitor.privacy', { hub: autoloopConfigured ? t('monitor.privacyHub') : '' })}</small></div>
    </section>
    </div>
  </section>
}
