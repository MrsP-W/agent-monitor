import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react'
import { contextLimits, defaultContextLimit, isAgyReviewModel, roleIds, type GroupSpeaker, type RoleId, type RoleModel, type RoleSetting, type DispatchBridge, type RolesSnapshot } from '../../shared/dispatch.ts'
import { IconChevronLeftOutlineMedium } from '../primitives/icons/index.tsx'
import { useForeground } from './foreground.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentInitials, agentKeys, countText, dispatchAgents, keepEffort, modelName } from './monitor/dispatch-view.ts'
import { isEscape } from './monitor/keys.ts'
import { sourcesNow, watchSources } from './monitor/sources.ts'
import css from './DispatchPage.module.css'

/** 「已保存」显示多久。 */
export const ROLE_SAVED_MS = 2_500

type Agent = Exclude<GroupSpeaker, 'me'>
/** 改上限时才带 context；改模型或强度不带，上限不动。 */
type Choice = { model: string; effort: string; context?: number }
type ModelGroup = { label: string; models: readonly RoleModel[] }
/** 角色固定归在原来那一组下面；codex-review 即使选了 Antigravity 模型，仍留在 Codex 组原来的位置。 */
const roleGroup = (id: RoleId): Agent => id.startsWith('agy') ? 'antigravity' : id.startsWith('codex') ? 'codex' : 'claude'
const effortKeys = { default: 'dispatch.roleEffort.default', low: 'dispatch.roleEffort.low', medium: 'dispatch.roleEffort.medium', high: 'dispatch.roleEffort.high', xhigh: 'dispatch.roleEffort.xhigh', max: 'dispatch.roleEffort.max', ultra: 'dispatch.roleEffort.ultra' } as const
/** 不认识的强度照原样写。 */
export const effortText = (id: string, t: WorkbenchText) => id in effortKeys ? t(effortKeys[id as keyof typeof effortKeys]) : id || '—'
/** 清单里没有的模型（选不到了，或清单没读到）也要写得出名字。 */
const looseName = (id: string, t: WorkbenchText) => id === 'default' ? t('dispatch.roleEffort.default') : modelName(id) || id

/** 换页再回来先显示上次看到的分工；哪些角色还在存也记着。 */
const memory: { roles?: RolesSnapshot | null | undefined; /** 读到时开着哪几家助手：开关变了，模型清单要重新读，之前的不再显示。 */ of?: string; saving: ReadonlySet<RoleId> } = { saving: new Set() }
/** 保存排着队来，离开这一页也不断。 */
let roleQueue: Promise<RolesSnapshot | null> | undefined
/** 每存一次、每取一次加一，晚到的旧结果不盖掉新的。 */
let rolesTurn = 0
const views = new Set<() => void>()
const keep = (change: Partial<typeof memory>) => { Object.assign(memory, change); for (const view of views) view() }
const watch = (view: () => void) => { views.add(view); const off = watchSources(view); return () => { views.delete(view); off() } }
const rolesNow = () => memory.of === sourcesNow() ? memory.roles : undefined
/** 测试之间清掉记住的分工。 */
export function resetRolesMemory() { memory.roles = undefined; memory.saving = new Set(); roleQueue = undefined; rolesTurn = 0 }

/** 默认分工：在 Claude 里直接派活时按它来，不影响委员会立的项目。放在监控台「设置」里，自己取、自己存。 */
export function DefaultRoles({ bridge, t, onBack }: { bridge: Pick<DispatchBridge, 'roles' | 'setRole'>; t: WorkbenchText; onBack: () => void }) {
  const roles = useSyncExternalStore(watch, rolesNow), sources = useSyncExternalStore(watch, sourcesNow), saving = useSyncExternalStore(watch, () => memory.saving)
  const foreground = useForeground()
  /** 没存上时再取一遍。 */
  const [reread, setReread] = useState(0)
  useEffect(() => {
    if (!foreground) return
    let live = true
    const turn = ++rolesTurn
    // 还有没存完的，等存完再取，免得取回旧的。
    const fresh = async (): Promise<RolesSnapshot | null> => { if (!roleQueue) return bridge.roles(); await roleQueue; return fresh() }
    void fresh().then(next => { if (live && turn === rolesTurn) keep({ roles: next, of: sources }) }, () => {})
    return () => { live = false }
  }, [bridge, foreground, reread, sources])
  const save = useCallback(async (id: RoleId, choice?: Choice) => {
    rolesTurn++
    const row = (change: (role: RoleSetting) => RoleSetting) => { if (memory.roles) keep({ roles: { ...memory.roles, roles: memory.roles.roles.map(role => role.id === id ? change(role) : role) } }) }
    const before = memory.roles?.roles.find(role => role.id === id)
    // 先按新选的显示，换到别的页再回来也不会看到旧的；没存上再退回。
    if (choice) row(({ missing: _, ...role }) => ({ ...role, ...choice, changed: true }))
    // 恢复默认：默认的模型要等存完才知道，上限的默认是定好的，先放回去。
    else row(role => role.context === undefined ? role : { ...role, context: defaultContextLimit })
    // 一个一个存，后一次带回来的一定比前一次新。
    const put = () => bridge.setRole(id, choice).catch(() => null), saved = roleQueue ? roleQueue.then(put) : put()
    roleQueue = saved
    // 存完之前这一行一直不能点，离开再进来也一样；不然这时改别的会把旧的模型和强度写回去。
    keep({ saving: new Set(memory.saving).add(id) })
    const next = await saved
    const still = new Set(memory.saving)
    still.delete(id)
    keep({ saving: still })
    rolesTurn++
    const last = roleQueue === saved
    if (last) roleQueue = undefined
    // 后面还有没存完的，只更新这一行；整份换掉会把它们先显示的新值盖回去。
    if (next && last) keep({ roles: next, of: sourcesNow() })
    else if (next) row(role => next.roles.find(item => item.id === id) ?? role)
    else { if (before) row(() => before); setReread(count => count + 1) }
    return next !== null
  }, [bridge])
  return <div className={css.dispatch} data-solo=""><DispatchRoles snapshot={roles} saving={saving} t={t} onSave={save} onBack={onBack} /></div>
}

/** 默认分工页：每类工作用哪个模型、想多深、上下文攒到多少就压缩。选了就存，下一件派出去的活按新的来。 */
export function DispatchRoles({ snapshot, saving, t, onSave, onBack }: {
  /** 还没取到时先写「正在读取」。 */
  snapshot: RolesSnapshot | null | undefined
  /** 还在存的角色（离开这一页前点的也算），存完之前那一行不能点。 */
  saving?: ReadonlySet<RoleId> | undefined
  t: WorkbenchText
  /** 不带 choice 是恢复默认；返回有没有存上。 */
  onSave: (id: RoleId, choice?: Choice) => Promise<boolean>
  onBack: () => void
}) {
  // 从设置里点进来，键盘的位置放到返回上。
  const back = useRef<HTMLButtonElement>(null)
  useEffect(() => { back.current?.focus({ preventScroll: true }) }, [])
  // 按 Esc 回到设置。
  useEffect(() => {
    const keydown = (event: globalThis.KeyboardEvent) => { if (isEscape(event) && !event.defaultPrevented) { event.preventDefault(); onBack() } }
    document.addEventListener('keydown', keydown)
    return () => document.removeEventListener('keydown', keydown)
  }, [onBack])
  const limitId = useId()
  return <section className={css.chat} data-default-roles-page="" aria-label={t('dispatch.roles')}>
    <header className={css.cHead}>
      <button ref={back} type="button" className={css.back} data-always="" aria-label={t('dispatch.rolesBack')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.roles')}</h2>
    </header>
    <div className={css.roles}>
      <p className={css.rIntro}>{t('dispatch.rolesIntro')}</p>
      {!snapshot ? <p className={css.rWait}>{t(snapshot === null ? 'dispatch.rolesNone' : 'dispatch.detailLoading')}</p> : (() => {
        // 「总负责」不在这里：每个项目有自己的总负责，它的模型和上限在项目的岗位分工里定。
        // 在设置里关掉的那家，不管清单还在不在，都打开后才能选；现在选的先留着，不算选不到了。
        const { off = [] } = snapshot, listed = (agent: Agent) => off.includes(agent) ? [] : snapshot.models[agent]
        const shown = snapshot.roles.filter((role): role is DefaultRole => role.id !== 'claude-lead').map(({ missing, ...role }): DefaultRole => missing && !off.includes(role.agent) ? { ...role, missing } : role)
        // 「做界面」是所在对话里的帮手，不单独设上限；别的角色有上限时才这么写。
        const shared = shown.some(role => role.context !== undefined)
        /** 「上限」是什么意思，写在第一个上限下面。 */
        const explained = roleIds.find(id => shown.some(role => role.id === id && role.context !== undefined))
        const reviewGroups: ModelGroup[] = [
          { label: t(agentKeys.codex), models: listed('codex').filter(item => !isAgyReviewModel(item.id)) },
          { label: t(agentKeys.antigravity), models: listed('antigravity').filter(item => isAgyReviewModel(item.id)) },
        ].filter(group => group.models.length > 0)
        const reviewModels = reviewGroups.flatMap(group => group.models)
        /** 审查现在选的那一家关掉了或清单没读到，另一家的还能选。 */
        const review = shown.find(role => role.id === 'codex-review'), reviewer: Agent = review && isAgyReviewModel(review.model) ? 'antigravity' : 'codex', mine = t(agentKeys[reviewer])
        const reviewGap = reviewGroups.length === 1 && reviewGroups[0]!.label !== mine ? t(off.includes(reviewer) ? 'dispatch.roleOtherOff' : 'dispatch.roleOtherOnly', { agent: mine, other: reviewGroups[0]!.label }) : undefined
        return dispatchAgents.map(agent => {
          const models = listed(agent), rows = roleIds.flatMap(id => roleGroup(id) === agent ? shown.filter(role => role.id === id) : [])
          return rows.length > 0 && <section key={agent} className={css.rGroup} data-agent={agent} aria-label={t(agentKeys[agent])}>
            <h3><span className={css.ava} data-agent={agent} data-small="" aria-hidden="true">{agentInitials[agent]}</span>{t(agentKeys[agent])}</h3>
            {models.length === 0 && <p className={css.rNone} data-off={off.includes(agent) ? '' : undefined}>{t(rows.some(role => role.id === 'codex-review') && reviewModels.length > 0 ? off.includes(agent) ? 'dispatch.roleOffButReview' : 'dispatch.roleNoModelsButReview' : off.includes(agent) ? 'dispatch.roleOff' : 'dispatch.roleNoModels', { agent: t(agentKeys[agent]) })}</p>}
            <ul>{rows.map(role => <RoleRow key={role.id} role={role}
              models={role.id === 'codex-review' ? reviewModels : models}
              groups={role.id === 'codex-review' ? reviewGroups : undefined} gap={role.id === 'codex-review' ? reviewGap : undefined}
              shared={shared && role.id === 'claude-ui'} limitId={limitId} explain={role.id === explained} pending={saving?.has(role.id) === true} t={t} onSave={onSave} />)}</ul>
          </section>
        })
      })()}
    </div>
  </section>
}

type DefaultRole = RoleSetting & { id: Exclude<RoleId, 'claude-lead'> }
function RoleRow({ role, models, groups, gap, shared, limitId, explain, pending, t, onSave }: { role: DefaultRole; models: readonly RoleModel[]; groups?: readonly ModelGroup[] | undefined; /** 现在选的那一家关掉了或没读到清单，写明先留着、能换成哪家。 */ gap?: string | undefined; shared: boolean; /** 「上限」那句解释的 id，和它是不是写在这一行。 */ limitId: string; explain: boolean; pending: boolean; t: WorkbenchText; onSave: (id: RoleId, choice?: Choice) => Promise<boolean> }) {
  /** 正在存的那一份：存的过程中先显示它，没存上就退回原值。 */
  const [saving, setSaving] = useState<{ choice?: Choice | undefined }>()
  const [note, setNote] = useState<'saved' | 'failed'>()
  const picks = useRef<HTMLDivElement>(null)
  const noteId = useId()
  const busy = saving !== undefined || pending, readOnly = models.length === 0
  const model = saving?.choice?.model ?? role.model, effort = saving?.choice?.effort ?? role.effort
  const context = saving?.choice?.context ?? role.context
  // 现有的上限不在可选的几档里也照样显示在框里。
  const limits = context === undefined || (contextLimits as readonly number[]).includes(context) ? contextLimits : [context, ...contextLimits]
  const known = models.find(item => item.id === model)
  // 现有的值不在清单里也照样显示在框里。
  const efforts = known ? known.efforts : effort ? [effort] : []
  const effortOptions = efforts.length === 0 || efforts.includes(effort) ? efforts : [effort, ...efforts]
  const name = t(`dispatch.role.${role.id}.name`)
  const missing = role.missing === true && !readOnly && !saving?.choice
  /** 模型还在、只是强度没有了，红框画在强度上。 */
  const badEffort = missing && known !== undefined && effortOptions.length > 0

  const save = async (choice?: Choice) => {
    if (busy) return
    refocus.current = picks.current?.contains(document.activeElement) ? document.activeElement as HTMLElement : null
    setSaving({ choice }); setNote(undefined)
    const ok = await onSave(role.id, choice)
    setSaving(undefined); setNote(ok ? 'saved' : 'failed')
  }
  // 存的时候框是灰的，键盘的位置会丢；存完放回刚才那个框，它没了就放到模型框。人已经去点别处了就不抢。
  const refocus = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const target = refocus.current
    if (busy || !target) return
    refocus.current = null
    if (document.activeElement === null || document.activeElement === document.body) (target.isConnected ? target : picks.current?.querySelector('select'))?.focus({ preventScroll: true })
  }, [busy])
  useEffect(() => {
    if (note !== 'saved') return
    const timer = setTimeout(() => setNote(undefined), ROLE_SAVED_MS)
    return () => clearTimeout(timer)
  }, [note])
  const pickModel = (id: string) => { const next = models.find(item => item.id === id); if (next) void save({ model: id, effort: keepEffort(next.efforts, effort) }) }
  const alert = note === 'failed' ? t('dispatch.roleFailed') : missing ? t('dispatch.roleMissing') : undefined

  return <li className={css.role} data-role={role.id} aria-busy={busy}>
    <div className={css.rText}>
      <h4>{name}<span role="status">{note === 'saved' && <span className={css.tag} data-s="done">{t('dispatch.roleSaved')}</span>}</span></h4>
      <p>{t(`dispatch.role.${role.id}.desc`)}</p>
    </div>
    <div ref={picks} className={css.rPick}>
      <select className={css.pick} value={model} disabled={busy || readOnly} data-readonly={readOnly ? '' : undefined} aria-label={t('dispatch.roleModelLabel', { role: name })}
        aria-invalid={(missing && !badEffort) || undefined} aria-describedby={alert ? noteId : undefined} onChange={event => pickModel(event.target.value)}>
        {!known && <option value={model} disabled={!readOnly}>{looseName(model, t)}</option>}
        {groups
          ? groups.map(group => <optgroup key={group.label} label={group.label}>
              {group.models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
            </optgroup>)
          : models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
      {effortOptions.length > 0 && <label className={css.pick} data-slot="effort" data-readonly={readOnly ? '' : undefined} data-off={busy ? '' : undefined} data-bad={badEffort ? '' : undefined}><span aria-hidden="true">{t('dispatch.roleEffortShort')}</span>
        <select value={effort} disabled={busy || readOnly} aria-invalid={badEffort || undefined} aria-label={t('dispatch.roleEffortLabel', { role: name })} onChange={event => void save({ model, effort: event.target.value })}>
          {effortOptions.map(id => <option key={id} value={id} disabled={!readOnly && !efforts.includes(id)}>{effortText(id, t)}</option>)}
        </select></label>}
      {context !== undefined ? <label className={css.pick} data-slot="context" data-readonly={readOnly ? '' : undefined} data-off={busy ? '' : undefined}><span aria-hidden="true">{t('dispatch.roleContextShort')}</span>
        <select value={context} disabled={busy || readOnly} aria-label={t('dispatch.roleContextLabel', { role: name })} aria-describedby={limitId} onChange={event => void save({ model, effort, context: Number(event.target.value) })}>
          {limits.map(limit => <option key={limit} value={limit}>{limit > 0 ? countText(limit) : t('dispatch.roleContext.none')}</option>)}
        </select></label> : shared && <span className={css.rShare} data-slot="context">{t('dispatch.roleContextShared')}</span>}
      {role.changed && !readOnly && <button type="button" className={css.more} disabled={busy} aria-label={t('dispatch.roleResetLabel', { role: name })} onClick={() => void save()}>{t('dispatch.roleReset')}</button>}
    </div>
    {explain && <p id={limitId} className={css.rHint}>{t('dispatch.roleContextHelp')}</p>}
    {gap && !alert && <p className={css.rHint}>{gap}</p>}
    {alert && <p id={noteId} className={css.rNote} role="alert">{alert}</p>}
  </li>
}
