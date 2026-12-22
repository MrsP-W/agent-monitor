import { useEffect, useId, useRef, useState } from 'react'
import { contextLimits, isAgyReviewModel, roleIds, type GroupSpeaker, type RoleId, type RoleModel, type RoleSetting, type RolesSnapshot } from '../../shared/dispatch.ts'
import { IconChevronLeftOutlineMedium } from '../primitives/icons/index.tsx'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import { agentInitials, agentKeys, countText, dispatchAgents, keepEffort, modelName } from './monitor/dispatch-view.ts'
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

/** 分工页：每个角色用哪个模型、想多深、上下文攒到多少就压缩。选了就存，下一件派出去的活按新的来。 */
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
  return <section className={css.chat} aria-label={t('dispatch.roles')}>
    <header className={css.cHead}>
      <button type="button" className={css.back} data-always="" aria-label={t('dispatch.back')} onClick={onBack}><IconChevronLeftOutlineMedium size={14} /></button>
      <h2>{t('dispatch.roles')}</h2>
    </header>
    <div className={css.roles}>
      <p className={css.rIntro}>{t('dispatch.rolesIntro')}</p>
      {!snapshot ? <p className={css.rWait}>{t('dispatch.detailLoading')}</p> : (() => {
        // 「做界面」是分工那段对话里的帮手，上限跟着「分工和收尾」走；它有上限时才这么写。
        const shared = snapshot.roles.some(role => role.id === 'claude-lead' && role.context !== undefined)
        const reviewGroups: ModelGroup[] = [
          { label: t(agentKeys.codex), models: snapshot.models.codex.filter(item => !isAgyReviewModel(item.id)) },
          { label: t(agentKeys.antigravity), models: snapshot.models.antigravity.filter(item => isAgyReviewModel(item.id)) },
        ].filter(group => group.models.length > 0)
        const reviewModels = reviewGroups.flatMap(group => group.models)
        return dispatchAgents.map(agent => {
          const models = snapshot.models[agent], rows = roleIds.flatMap(id => roleGroup(id) === agent ? snapshot.roles.filter(role => role.id === id) : [])
          return rows.length > 0 && <section key={agent} className={css.rGroup} data-agent={agent} aria-label={t(agentKeys[agent])}>
            <h3><span className={css.ava} data-agent={agent} data-small="" aria-hidden="true">{agentInitials[agent]}</span>{t(agentKeys[agent])}</h3>
            {models.length === 0 && <p className={css.rNone}>{t('dispatch.roleNoModels')}</p>}
            <ul>{rows.map(role => <RoleRow key={role.id} role={role}
              models={role.id === 'codex-review' ? reviewModels : models}
              groups={role.id === 'codex-review' ? reviewGroups : undefined}
              shared={shared && role.id === 'claude-ui'} pending={saving?.has(role.id) === true} t={t} onSave={onSave} />)}</ul>
          </section>
        })
      })()}
    </div>
  </section>
}

function RoleRow({ role, models, groups, shared, pending, t, onSave }: { role: RoleSetting; models: readonly RoleModel[]; groups?: readonly ModelGroup[] | undefined; shared: boolean; pending: boolean; t: WorkbenchText; onSave: (id: RoleId, choice?: Choice) => Promise<boolean> }) {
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
        <select value={context} disabled={busy || readOnly} aria-label={t('dispatch.roleContextLabel', { role: name })} onChange={event => void save({ model, effort, context: Number(event.target.value) })}>
          {limits.map(limit => <option key={limit} value={limit}>{limit > 0 ? countText(limit) : t('dispatch.roleContext.none')}</option>)}
        </select></label> : shared && <span className={css.rShare} data-slot="context">{t('dispatch.roleContextShared')}</span>}
      {role.changed && !readOnly && <button type="button" className={css.more} disabled={busy} aria-label={t('dispatch.roleResetLabel', { role: name })} onClick={() => void save()}>{t('dispatch.roleReset')}</button>}
    </div>
    {alert && <p id={noteId} className={css.rNote} role="alert">{alert}</p>}
  </li>
}
