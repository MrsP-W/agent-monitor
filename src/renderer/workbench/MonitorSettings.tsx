import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react'
import type { ExplainKeyArgs, ExplainKeyResult, ExplainKeyStatus } from '../../main/ipc.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import type { MonitorAgent, MonitorSession, MonitorSnapshot, MonitorSourceStatus } from './monitor/model.ts'
import { useMarkdownDelegate } from '../primitives/markdown/MarkdownDelegate.tsx'
import css from './WorkbenchShell.module.css'

/** Agents in the status bar and source settings. */
export const monitorAgents = ['codex', 'claude', 'antigravity'] as const
/** Source order of the dispatch center. Event tags and usage cards reuse its numbering. */
export const dispatchSources = ['codex', 'antigravity', 'claude'] as const
type MonitorSwitch = MonitorAgent | 'error' | 'approval' | 'keepInTray'
/** 「帮我解读」的开关、已允许解读的项目、敏感词和本月用量。 */
export type ExplainSettings = { readonly enabled: boolean; readonly projects: readonly string[]; readonly sensitiveWords: readonly string[]
  readonly monthTokens: number; readonly monthLimit: number; readonly month: string }
type MonitorOption = 'quota' | 'done' | 'openAtLogin'
/** openAtLogin 以系统登录项的状态为准，needs-approval 表示还要在系统设置里允许。 */
type MonitorOptions = { readonly quota: boolean; readonly done: boolean; readonly openAtLogin: 'on' | 'off' | 'needs-approval' }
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
 * @returns The status label shared by the source and settings pages.
 */
export function sourceStatusKey(status: MonitorSourceStatus | undefined) {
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
    setTheme(value)
    try { localStorage.setItem('dsh-monitor-theme', value) }
    catch (_error) { /* Storage can be unavailable in an embedded document. */ }
  }
  const [settings, setSettings] = useState<Settings>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  useEffect(() => {
    let active = true
    const refresh = () => void bridge?.get().then(value => { if (active) setSettings(value) }, () => { if (active) setError(true) })
    refresh()
    window.addEventListener('monitor-settings-changed', refresh)
    return () => { active = false; window.removeEventListener('monitor-settings-changed', refresh) }
  }, [bridge])
  // 去系统设置里批准登录项后切回来，状态要跟上。
  const pendingLogin = settings?.options?.openAtLogin === 'needs-approval'
  useEffect(() => {
    if (!pendingLogin) return
    const refresh = () => void bridge?.get().then(setSettings, () => setError(true))
    window.addEventListener('focus', refresh)
    return () => window.removeEventListener('focus', refresh)
  }, [pendingLogin, bridge])
  const save = async (pending: Promise<Settings> | undefined) => {
    if (!pending) return
    setSaving(true)
    try {
      setSettings(await pending)
      setError(false)
    } catch { setError(true) }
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
    busy: !settings || saving, settingsFileDamaged: settings?.settingsFileDamaged, error, change, options: settings?.options, changeOption }
}

type Preferences = ReturnType<typeof useMonitorSettings>

function Switch({ name, label, preferences }: { name: MonitorSwitch; label: string; preferences: Preferences }) {
  return <input className={css.settingSwitch} type="checkbox" role="switch" aria-label={label}
    checked={!preferences.disabled.includes(name)} disabled={preferences.busy}
    onChange={event => { void preferences.change(name, event.target.checked) }} />
}

function OptionRow({ name, t, preferences }: { name: MonitorOption; t: WorkbenchText; preferences: Preferences }) {
  const value = preferences.options?.[name]
  if (value === undefined) return null
  const label = t(`monitor.option.${name}`)
  return <><label className={css.settingRow}>
    <span>{label}<small>{t(`monitor.option.${name}.help`)}</small></span>
    <input className={css.settingSwitch} type="checkbox" role="switch" aria-label={label} checked={value !== false && value !== 'off'} disabled={preferences.busy}
      onChange={event => { void preferences.changeOption(name, event.target.checked) }} />
  </label>
  {value === 'needs-approval' && <p className={css.settingsNote} role="status">{t('monitor.option.needsApproval')}</p>}</>
}

function NotifyRow({ name, t, preferences }: { name: 'error' | 'approval' | 'keepInTray'; t: WorkbenchText; preferences: Preferences }) {
  const label = t(`monitor.notify.${name}`)
  return <label className={css.settingRow}><span>{label}</span><Switch name={name} preferences={preferences} label={label} /></label>
}

/**
 * The one theme control, shared by the header and the settings page.
 * @param props - Translator and the theme preference.
 * @returns Day, night and follow-system choices, in that order.
 */
export function ThemeSwitch({ t, preferences }: { t: WorkbenchText; preferences: Pick<Preferences, 'theme' | 'chooseTheme'> }) {
  return <div className={css.themeSeg} role="group" aria-label={t('monitor.theme')}>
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
  const apply = useCallback((result: ExplainKeyResult) => {
    setBusy(false)
    if (!result.ok) { setError(result.reason); return }
    setStatus(result.status)
    setError(undefined)
    setEditing(false)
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
    setDraft('')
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
            <span>{t(`explain.keyOption.${source}`)}</span>
            <input type="radio" name="explain-key-source" checked={status.source === source} disabled={busy || (source === 'harness' && !status.harnessInstalled)}
              onChange={() => void update('select', source)} />
          </label>)}
      </div>
      {status.source === 'own' && <>
        {status.ownSaved && !editing ? <div className={css.settingRow}>
          <span>{t('model.saved')}</span>
          <span className={css.settingActions}>
            <button className={css.settingsButton} type="button" disabled={busy} onClick={() => { changeDraft(''); setEditing(true) }}>{t('explain.replaceKey')}</button>
            <button className={css.settingsButton} type="button" disabled={busy} onClick={() => void update('delete')}>{t('explain.deleteKey')}</button>
          </span>
        </div> : <form className={css.settingRow} onSubmit={event => { event.preventDefault(); if (!busy && draft.trim()) void update('save', draft) }}>
          <input className={css.settingsInput} type="password" autoComplete="new-password" spellCheck={false} aria-label={t('explain.keyOption.own')}
            placeholder={t('explain.keyPlaceholder')} value={draft} disabled={busy} onChange={event => changeDraft(event.target.value)} />
          <button className={css.settingsButton} type="submit" disabled={busy || !draft.trim()}>{t('model.save')}</button>
          {editing && <button className={css.settingsButton} type="button" disabled={busy} onClick={() => { changeDraft(''); setEditing(false) }}>{t('model.cancel')}</button>}
        </form>}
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
  if (!explain) return null
  const duplicate = explain.sensitiveWords.some(item => item.toLowerCase() === word.trim().toLowerCase())
  const addWord = (event: FormEvent) => {
    event.preventDefault()
    const value = word.trim()
    if (!value || duplicate) return
    setWord('')
    void explain.addWord(value)
  }
  return <section className={css.settingsGroup} aria-label={t('explain.title')}>
    <h3>{t('explain.title')}</h3>
    <label className={css.settingRow}>
      <span>{t('explain.enable')}<small>{t('explain.help')}</small></span>
      <input className={css.settingSwitch} type="checkbox" role="switch" aria-label={t('explain.title')}
        checked={explain.enabled} disabled={preferences.busy} onChange={event => { void explain.setEnabled(event.target.checked) }} />
    </label>
    {explain.manageKey && <ExplainKeySettings t={t} manage={explain.manageKey} />}
    <div className={css.settingsBlock}>
      <h4>{t('explain.projects')}</h4>
      {explain.projects.length === 0 && <p className={css.settingsNote}>{t('explain.noProjects')}</p>}
      {explain.projects.map(path => <div className={css.settingRow} key={path}>
        <span className={css.settingsPath}>{path}</span>
        <button type="button" className={css.settingsButton} disabled={preferences.busy} aria-label={`${t('explain.remove')} ${path}`} onClick={() => void explain.removeProject(path)}>{t('explain.remove')}</button>
      </div>)}
    </div>
    <div className={css.settingsBlock}>
      <h4>{t('explain.words')}</h4>
      <p className={css.settingsNote}>{t('explain.wordsHelp')}</p>
      {explain.sensitiveWords.map(item => <div className={css.settingRow} key={item}>
        <span className={css.settingsPath}>{item}</span>
        <button type="button" className={css.settingsButton} disabled={preferences.busy} aria-label={`${t('explain.remove')} ${item}`} onClick={() => void explain.removeWord(item)}>{t('explain.remove')}</button>
      </div>)}
      <form className={css.settingRow} onSubmit={addWord}>
        <input className={css.settingsInput} type="text" aria-label={t('explain.wordInput')} placeholder={t('explain.wordPlaceholder')} value={word} disabled={preferences.busy} onChange={event => setWord(event.target.value)} />
        <button type="submit" className={css.settingsButton} disabled={preferences.busy || duplicate || word.trim() === ''}>{t('explain.addWord')}</button>
      </form>
      {duplicate && <p role="status">{t('explain.duplicate')}</p>}
    </div>
    <div className={css.settingRow}><span>{t('explain.usage')}</span>
      <span>{t('explain.usageValue', { used: inWan(explain.monthTokens), limit: inWan(explain.monthLimit) })}</span></div>
  </section>
}

/**
 * @param props - Unfiltered local source facts, saved settings and the host's model settings group.
 * @returns The standalone settings page.
 */
export function MonitorSettings({ t, preferences, sessions, health, widgetUpdatedAt, now, autoloopConfigured, onDefaultRoles, children }: {
  t: WorkbenchText; preferences: Preferences; sessions: readonly MonitorSession[]; health: MonitorSnapshot['health']
  widgetUpdatedAt: number | undefined; now: number; autoloopConfigured: boolean
  /** 打开默认分工；本机不能派活时不给，这一组不出现。 */
  onDefaultRoles?: (() => void) | undefined; children: ReactNode
}) {
  const { openExternalLink } = useMarkdownDelegate()
  const updated = widgetUpdatedAt !== undefined && new Date(widgetUpdatedAt).toLocaleString()
  return <section className={css.monitorSettings} data-monitor-region="settings">
    <h2>{t('rail.settings')}</h2>
    {preferences.settingsFileDamaged && <p role="status">{t('monitor.settingsFileDamaged')}</p>}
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
      <NotifyRow name="approval" t={t} preferences={preferences} />
      <OptionRow name="quota" t={t} preferences={preferences} />
      <OptionRow name="done" t={t} preferences={preferences} />
    </section>
    <section className={css.settingsGroup}>
      <h3>{t('monitor.startup')}</h3>
      <OptionRow name="openAtLogin" t={t} preferences={preferences} />
      <NotifyRow name="keepInTray" t={t} preferences={preferences} />
    </section>
    <section className={css.settingsGroup}>
      <h3>{t('monitor.dataSources')}</h3>
      {monitorAgents.map(agent => <label className={css.settingRow} key={agent}>
        <span>{t(agentKey(agent))}<small>{t('monitor.sourceCount', { count: sessions.filter(item => item.agent === agent).length })} · {t(sourceStatusKey(health?.[agent]?.status))}</small></span>
        <Switch name={agent} preferences={preferences} label={t('monitor.showAgent', { agent: t(agentKey(agent)) })} />
      </label>)}
      {preferences.extraHomes && <div className={css.settingsBlock}>
        <h4>额外的 Codex 记录目录</h4>
        {preferences.extraHomes.map(path => <div className={css.settingRow} key={path}>
          <span className={css.settingsPath}>{path}{preferences.invalidHomes?.includes(path) && <small>目录已变更或不可用，请重新选择</small>}</span>
          <button type="button" className={css.settingsButton} disabled={preferences.busy} onClick={() => void preferences.removeHome(path)}>移除</button>
        </div>)}
        <div className={css.settingRow}>
          <button type="button" className={css.settingsButton} disabled={preferences.busy} onClick={() => void preferences.addHome()}>添加目录…</button>
        </div>
      </div>}
      <div className={css.settingRow}><span>{t('monitor.widgetSource')}<small>
        {updated ? t('monitor.lastUpdated', { time: updated }) : t('monitor.noUpdate')}
        {widgetUpdatedAt !== undefined && now - widgetUpdatedAt > 300_000 && ` · ${t('monitor.olderThanFive')}`}
      </small></span></div>
    </section>
    {onDefaultRoles && <section className={css.settingsGroup} aria-label={t('monitor.defaultRoles')}>
      <h3>{t('monitor.defaultRoles')}</h3>
      <div className={css.settingRow}><span>{t('monitor.defaultRoles.help')}</span>
        <button type="button" className={css.settingsButton} data-default-roles="" aria-label={t('monitor.defaultRoles.openLabel')} onClick={onDefaultRoles}>{t('monitor.defaultRoles.open')}</button></div>
    </section>}
    <ExplainSettingsGroup t={t} preferences={preferences} />
    {children}
    <section className={css.settingsGroup}>
      <h3>{t('monitor.about')}</h3>
      <div className={css.settingRow}><span>{t('monitor.version')}<small>{preferences.version ?? '—'}</small></span>
        {openExternalLink && <button type="button" className={css.settingsButton} onClick={() => void openExternalLink(RELEASES_URL)}>{t('monitor.releases')}</button>}</div>
      <div className={`${css.settingRow} ${css.settingsNote}`}>{t('monitor.privacy', { hub: autoloopConfigured ? t('monitor.privacyHub') : '' })}</div>
    </section>
    {preferences.error && <p role="alert">{t('monitor.settingsError')}</p>}
  </section>
}
