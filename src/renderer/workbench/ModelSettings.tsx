import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import css from './ModelSettings.module.css'

/** Source of a credential visible to the local editor. */
export type KeySource = 'none' | 'saved' | 'env' | 'projectEnv' | 'homeEnv'
export type ModelSaveStep = 'writeKey' | 'switchSettings' | 'removeOldKey' | 'clearKey'
/** Errors safe to show without including YAML diagnostics. */
export type SettingsFailure = 'invalid' | 'stale' | 'covered' | 'unavailable' | 'inUse' | 'inheritance' | 'shared' | 'confirmEndpoint' | 'wholeBlock' | ModelSaveStep
/** Editable connection fields and the offline model catalog of one provider. */
export interface ProviderView {
  route: string
  dynamic: boolean
  api: string
  baseURL: string
  fallbackURL: string
  endpointSource: 'configured' | 'loginShell' | 'processEndpoint' | 'homeEndpoint' | 'catalogEndpoint' | 'unknownEndpoint'
  shared: boolean
  maxTokens: number | null
  models: string[]
  efforts: Record<string, string[]>
  source: KeySource
  canClear: boolean
  keyLocked: boolean
}
type Selection = { provider: string; model: string; reasoningEffort: string }
/** Detached profile view. Credential values and unrelated configuration stay in the host. */
export interface ModelSnapshot {
  profile: string
  version: string
  inheritanceUnavailable: boolean
  pending: { ticket: string; route: string; step: ModelSaveStep } | null
  official: ProviderView
  providers: ProviderView[]
  protocols: string[]
  defaults: Selection
  dynamic: { defaults: boolean; providers: boolean }
  covered: Record<'official' | 'providers' | 'defaults', boolean>
}
/** One configuration edit submitted against an opened revision. */
export type ModelChange =
  | { kind: 'official'; baseURL: string; maxTokens: number | null }
  | { kind: 'add' | 'edit'; route: string; api: string; baseURL: string; models: string[] }
  | { kind: 'remove'; route: string }
  | ({ kind: 'defaults' } & Selection)
type Intent = 'keep' | 'clear' | 'set' | 'separate'
type Reply<T> = { ok: true; data: T } | { ok: false; error: SettingsFailure }
type ReloadMessage = 'saved' | 'partialShared' | 'partialStale' | 'covered' | 'stale' | ''
type ReadRetry = { error: SettingsFailure; message: ReloadMessage; target: string }

function readFailureNotice(retry: ReadRetry) {
  switch (retry.message) {
    case 'saved': return 'savedReloadFailed'
    case 'partialShared': return 'sharedReloadFailed'
    case 'partialStale': return 'staleKeyReloadFailed'
    case 'covered': return 'coveredReloadFailed'
    case 'stale':
    case '': return retry.error
  }
}

/** Narrow IPC capabilities provided by the standalone preload. */
export interface ModelSettingsBridge {
  read(): Promise<Reply<ModelSnapshot>>
  save(request: { version: string; change: ModelChange; key: Intent; value?: string }): Promise<Reply<{ ticket: string | null }>>
  key(request: { ticket: string }): Promise<Reply<null>>
}

const newRoute = ''
const emptyProvider: ProviderView = { route: '', dynamic: false, api: '', baseURL: '', fallbackURL: '', endpointSource: 'unknownEndpoint', shared: false, maxTokens: null, models: [], efforts: {}, source: 'none', canClear: false, keyLocked: false }
type Save = (change: ModelChange, intent?: Intent, secret?: string) => Promise<void>

const draftKey = 'dsh-monitor-new-provider'
type ProviderDraft = Pick<ModelSnapshot, 'profile' | 'version'> & { route: string; api: string; url: string; models: string }
function storeProviderDraft(draft?: ProviderDraft) {
  try {
    if (draft) sessionStorage.setItem(draftKey, JSON.stringify(draft))
    else sessionStorage.removeItem(draftKey)
  } catch { /* 窗口存储不可用时仍可编辑。 */ }
}
function readProviderDraft(data: ModelSnapshot): ProviderDraft | undefined {
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null')
    if (draft?.profile === data.profile && draft.version === data.version && !data.pending && !data.covered.providers && !data.dynamic.providers &&
      [draft.route, draft.api, draft.url, draft.models].every(value => typeof value === 'string')) return draft
  } catch { /* 无法读取的草稿按过期处理。 */ }
  storeProviderDraft()
}
/** 自己存过别的设置后版本会变，没存的新增服务商跟着换成新版本，不当成过期的。 */
function carryProviderDraft(before: ModelSnapshot, after: ModelSnapshot) {
  const draft = readProviderDraft(before)
  if (draft && before.profile === after.profile) storeProviderDraft({ ...draft, version: after.version })
}

/** 设置分两块，各存各的：存其中一块时，另一块读到的内容没变就不动它，没存的输入留着。 */
type Part = 'connection' | 'defaults'
/** 这一块显示的内容，用来判断是不是在别处改过。 */
function partContent(part: Part, data: ModelSnapshot, route: string) {
  if (part === 'defaults') return JSON.stringify([data.profile, data.defaults, data.covered.defaults, data.dynamic.defaults])
  const official = route === data.official.route
  const { efforts: _efforts, ...shown } = (official ? data.official : data.providers.find(p => p.route === route)) ?? emptyProvider
  return JSON.stringify([data.profile, shown, data.protocols, official ? data.covered.official : data.covered.providers, !official && data.dynamic.providers, data.inheritanceUnavailable])
}

function Connection({ data, current, t, save, draft, cancel }: {
  data: ModelSnapshot; current: ProviderView; t: WorkbenchText; save: Save; draft: ProviderDraft | undefined; cancel(): void
}) {
  const official = current.route === data.official.route
  const adding = !current.route
  const locked = official ? data.covered.official : data.covered.providers
  const [route, setRoute] = useState(draft?.route ?? current.route)
  const [url, setUrl] = useState(draft?.url ?? current.baseURL)
  const [api, setApi] = useState(draft?.api ?? (adding ? data.protocols[0] ?? '' : current.api))
  const [models, setModels] = useState(draft?.models ?? current.models.join('\n'))
  const [tokens, setTokens] = useState(String(current.maxTokens ?? ''))
  const [secret, setSecret] = useState('')
  const [separate, setSeparate] = useState(false)
  const [clear, setClear] = useState(false)
  const [removing, setRemoving] = useState(false)
  useLayoutEffect(() => {
    if (!adding) return
    const address = URL.parse(url)
    const safeUrl = address?.username || address?.password || /[?#]/u.test(url) ? '' : url
    storeProviderDraft({ profile: data.profile, version: data.version, route, api, models, url: safeUrl })
  }, [adding, data.profile, data.version, route, api, models, url])
  function submit(event: FormEvent) {
    event.preventDefault()
    const change: ModelChange = official ? { kind: 'official', baseURL: url.trim(), maxTokens: tokens ? Number(tokens) : null }
      : { kind: adding ? 'add' : 'edit', route, api, baseURL: url.trim(), models: models.split(/\r?\n/u).map(s => s.trim()).filter(Boolean) }
    void save(change, secret ? separate ? 'separate' : 'set' : clear ? 'clear' : 'keep', secret)
  }
  return <form onSubmit={submit} className={css.form}>
    {locked && !data.inheritanceUnavailable && <p>{t('model.covered')}</p>}
    {current.dynamic && <p>{t('model.dynamic')}</p>}
    <fieldset className={css.fields} disabled={locked || current.dynamic}>
      {adding && <label>{t('model.route')}<input required value={route} onChange={e => setRoute(e.target.value)} /></label>}
      {!official && <label>{t('model.api')}<select value={api} onChange={e => setApi(e.target.value)}>
        <option value="">{t('model.inherit')}</option>{data.protocols.map(id => <option key={id}>{id}</option>)}
      </select></label>}
      <label>{t('model.endpoint')}<input type="url" value={url} placeholder={current.fallbackURL} onChange={e => setUrl(e.target.value)} /></label>
      {!adding && <p>{t('model.actualEndpoint')} · {t(`model.${current.endpointSource}`)}
        {current.endpointSource !== 'unknownEndpoint' && <> <code>{current.baseURL || current.fallbackURL}</code></>}
      </p>}
      {!url.trim() && ['loginShell', 'homeEndpoint', 'processEndpoint'].includes(current.endpointSource) &&
        <button className={css.button} type="button" onClick={() => setUrl(current.fallbackURL)}>{t('model.confirmAddress')}</button>}
      {official ? <label>{t('model.tokens')}<input type="number" min="1" step="1" value={tokens} onChange={e => setTokens(e.target.value)} /></label>
        : <label>{t('model.models')}<textarea rows={3} value={models} onChange={e => setModels(e.target.value)} /></label>}
      <label>{t('model.key')}<input type="password" pattern="[!-~]+" autoComplete="new-password" spellCheck={false} required={separate} disabled={current.keyLocked || (current.shared && !separate)}
        value={secret} onChange={(e) => { setSecret(e.target.value); setClear(false) }} /></label>
      <p>{clear ? t('model.clearing') : t(`model.${current.source}`)}</p>
      {(current.keyLocked || ['env', 'projectEnv', 'homeEnv'].includes(current.source)) && <p>{t('model.localOnly')}</p>}
      {!adding && url.trim() !== current.baseURL && <p>{t('model.rekey')}</p>}
      {current.shared && <><p>{t('model.shared')}</p><button className={css.button} type="button" aria-pressed={separate}
        onClick={() => { setSeparate(!separate); setSecret('') }}>{t(separate ? 'model.cancel' : 'model.separate')}</button></>}
      <div className={css.actions}>
        <button className={css.button} type="submit">{t('model.save')}</button>
        {adding && <button className={css.button} type="button" onClick={cancel}>{t('model.cancel')}</button>}
        {current.canClear && <button className={css.button} type="button" aria-pressed={clear} onClick={() => { setClear(!clear); setSecret('') }}>{t(clear ? 'model.cancel' : 'model.clear')}</button>}
        {!official && !adding && <button className={css.button} type="button" onClick={() => setRemoving(!removing)}>{t(removing ? 'model.cancel' : 'model.remove')}</button>}
      </div>
      {removing && <button className={css.button} type="button" onClick={() => { void save({ kind: 'remove', route }) }}>{t('model.confirmRemove')}</button>}
    </fieldset>
  </form>
}

function Defaults({ data, t, save, chosen, select }: {
  data: ModelSnapshot; t: WorkbenchText; save: Save; chosen: Selection | undefined; select(next: Selection): void
}) {
  const providers = [data.official, ...data.providers].filter(p => Object.keys(p.efforts).length > 0)
  const offered = chosen && providers.find(p => p.route === chosen.provider)?.efforts[chosen.model]
  const configured = () => {
    const current = providers.find(p => p.route === data.defaults.provider)
    const provider = current ?? providers[0]
    const model = current && Object.hasOwn(current.efforts, data.defaults.model) ? data.defaults.model : Object.keys(provider?.efforts ?? {})[0] ?? ''
    return { provider: provider?.route ?? '', model, reasoningEffort: provider?.efforts[model]?.includes(data.defaults.reasoningEffort) ? data.defaults.reasoningEffort : '' }
  }
  // 选的那个已经没有了，就回到现在用的。
  const selection = chosen && offered && (!chosen.reasoningEffort || offered.includes(chosen.reasoningEffort)) ? chosen : configured()
  const models = providers.find(p => p.route === selection.provider)?.efforts ?? {}
  const options = (items: string[]) => items.map(id => <option key={id}>{id}</option>)
  return <form className={css.group} onSubmit={(e) => { e.preventDefault(); void save({ kind: 'defaults', ...selection }) }}>
    <h4>{t('model.defaults')}</h4>
    {data.covered.defaults && !data.inheritanceUnavailable && <p>{t('model.covered')}</p>}
    {data.dynamic.defaults && <p>{t('model.dynamic')}</p>}
    <fieldset className={css.fields} disabled={data.covered.defaults || data.dynamic.defaults}>
      <label>{t('model.provider')}<select value={selection.provider} onChange={(e) => {
        const provider = providers.find(p => p.route === e.target.value)
        if (!provider) throw new Error('Selected default provider is missing from model settings')
        select({ provider: provider.route, model: Object.keys(provider.efforts)[0] ?? '', reasoningEffort: '' })
      }}>{options(providers.map(p => p.route))}</select></label>
      <label>{t('model.model')}<select value={selection.model} onChange={e => select({ ...selection, model: e.target.value, reasoningEffort: '' })}>
        {options(Object.keys(models))}</select></label>
      <label>{t('model.effort')}<select value={selection.reasoningEffort} onChange={e => select({ ...selection, reasoningEffort: e.target.value })}>
        <option value="">{t('model.inherit')}</option>{options(models[selection.model] ?? [])}</select></label>
      <div className={css.actions}><button className={css.button} type="submit" disabled={!Object.hasOwn(models, selection.model)}>{t('model.save')}</button></div>
    </fieldset>
  </form>
}

/** Render the standalone editor supplied by the monitor host.
 * @param props - the model operations and workbench translator.
 * @returns the desktop profile forms and save status.
 */
export function ModelSettings({ bridge, t }: { bridge: ModelSettingsBridge; t: WorkbenchText }) {
  const [data, setData] = useState<ModelSnapshot>()
  const [route, pick] = useState('deepseek-official')
  const [draft, setDraft] = useState<ProviderDraft>()
  const [status, setStatus] = useState<SettingsFailure | ReloadMessage | 'loading' | 'partial' | ReadRetry>('loading')
  const [busy, setBusy] = useState(false)
  /** 变了就重建连接那张表单。 */
  const [generation, setGeneration] = useState(0)
  /** 选了还没存的默认模型。 */
  const [chosen, choose] = useState<Selection>()
  const acted = useRef<Part>('connection')
  const lastRead = useRef<ModelSnapshot>()
  type Ticket = Pick<NonNullable<ModelSnapshot['pending']>, 'ticket' | 'route'>
  const [pending, setPending] = useState<Ticket | null>(null)
  useEffect(() => {
    let active = true
    void bridge.read().then((r) => {
      if (!active) return
      if (r.ok) {
        const restored = readProviderDraft(r.data)
        setDraft(restored); pick(restored ? newRoute : r.data.official.route)
        lastRead.current = r.data
        setData(r.data); setPending(r.data.pending); setStatus(r.data.pending?.step ?? '')
      }
      else setStatus(r.error)
    }, () => { if (active) setStatus('unavailable') })
    return () => { active = false }
  }, [bridge])
  function selectRoute(target: string) {
    if (data && target === newRoute) setDraft(readProviderDraft(data))
    pick(target); setStatus('')
  }
  async function reload(message: ReloadMessage, target = route) {
    const r = await bridge.read().catch((): Reply<ModelSnapshot> => ({ ok: false, error: 'unavailable' }))
    if (!r.ok) {
      // 存的是默认模型时，上面没存的连接还在屏幕上，先锁住，读到了再接着填。
      if (acted.current === 'connection') setData(undefined)
      setStatus({ error: r.error, message, target })
      return
    }
    const before = lastRead.current
    const unchanged = (part: Part) => part !== acted.current && !!before && partContent(part, before, route) === partContent(part, r.data, route)
    if (before && (message === 'saved' || message === 'partialShared')) carryProviderDraft(before, r.data)
    lastRead.current = r.data
    setData(r.data); setPending(r.data.pending)
    if (!unchanged('defaults')) choose(undefined)
    if (unchanged('connection')) { setStatus(r.data.pending?.step ?? message); return }
    setGeneration(n => n + 1)
    const restored = readProviderDraft(r.data)
    setDraft(restored)
    pick(target === newRoute && restored ? newRoute : r.data.providers.some(p => p.route === target) ? target : r.data.official.route)
    setStatus(r.data.pending?.step ?? message)
  }
  async function finishKey(step: Ticket) {
    setPending(step)
    const r = await bridge.key({ ticket: step.ticket }).catch((): Reply<null> => ({ ok: false, error: 'unavailable' }))
    if (!r.ok && r.error !== 'stale' && r.error !== 'shared' && r.error !== 'covered') { setStatus(r.error === 'unavailable' ? 'partial' : r.error); return }
    setPending(null)
    await reload(r.ok ? 'saved' : r.error === 'covered' ? 'covered' : r.error === 'shared' ? 'partialShared' : 'partialStale', step.route)
  }
  const save: Save = async (change, intent = 'keep', secret) => {
    if (!data || busy) return
    setBusy(true); setStatus('')
    acted.current = change.kind === 'defaults' ? 'defaults' : 'connection'
    try {
      const r = await bridge.save({ version: data.version, change, key: intent, ...(secret ? { value: secret } : {}) })
      if (!r.ok) { if (r.error === 'stale') await reload('stale'); else setStatus(r.error); return }
      if (change.kind === 'add') { storeProviderDraft(); setDraft(undefined) }
      const target = 'route' in change ? change.route : route
      if (r.data.ticket) {
        setGeneration(n => n + 1)
        await finishKey({ ticket: r.data.ticket, route: target })
      } else await reload('saved', target)
    } catch { setStatus('unavailable') }
    finally { setBusy(false) }
  }
  async function retry() {
    setBusy(true)
    try {
      if (pending) await finishKey(pending)
      else if (typeof status === 'object') await reload(status.message, status.target)
      else await reload('')
    } finally { setBusy(false) }
  }
  const notice = typeof status === 'object' ? readFailureNotice(status) : status
  const canRetry = !!pending || typeof status === 'object' || status === 'unavailable' || status === 'inheritance'
  const current = data?.providers.find(p => p.route === route) ?? (route === newRoute ? emptyProvider : data?.official)
  return <section className={css.editor} aria-label={t('monitor.harnessModels')}>
    <h3>{t('monitor.harnessModels')}</h3>
    {data && <p>{t('model.profile')} <code>{data.profile}</code></p>}
    {notice && <p role={['saved','loading'].includes(notice) ? 'status' : 'alert'}>{t(`model.${notice}`)}
      {canRetry && <button className={css.button} type="button" disabled={busy} onClick={() => void retry()}>{t('model.retry')}</button>}</p>}
    {status === 'loading' && <div className={css.placeholder} aria-hidden="true">{Array.from({ length: 9 }, (_, index) => <i key={index} />)}</div>}
    {data?.inheritanceUnavailable && <p>{t('model.inheritance')}</p>}
    {pending && <code>{pending.route}</code>}
    {data && current && !pending && <fieldset className={css.body} disabled={busy || data.inheritanceUnavailable || typeof status === 'object'}>
      <div className={css.group}>
        <label>{t('model.provider')}<select value={route} onChange={e => selectRoute(e.target.value)}>
          <option value={data.official.route}>{t('model.official')}</option>
          {data.providers.map(p => <option key={p.route}>{p.route}</option>)}
          <option value={newRoute} disabled={data.covered.providers || data.dynamic.providers}>{t('model.add')}</option>
        </select></label>
        {!data.inheritanceUnavailable && data.covered.providers && current === data.official && <p className={css.fieldNote}>{t('model.add')} · {t('model.covered')}</p>}
        {data.dynamic.providers && <p className={css.fieldNote}>{t('model.dynamic')}</p>}
        <Connection key={generation + ':' + route} data={data} current={current} t={t} save={save}
          draft={route === newRoute ? draft : undefined} cancel={() => { storeProviderDraft(); selectRoute(data.official.route) }} />
      </div>
      <Defaults data={data} t={t} save={save} chosen={chosen} select={choose} />
    </fieldset>}
  </section>
}
