import { useState } from 'react'
import { dailyFamilies, dailyModes, type DailyChoice, type DailyFamily, type DailyMode, type DailyPlan } from '../../shared/daily-plan.ts'
import { formatDayTime, localInput, nextNine } from './daily-time.ts'
import type { WorkbenchKey } from './locales/workbench.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import css from './DailyPlan.module.css'
import { useSlide } from '../motion.ts'

const LONGEST = 8 * 86_400

const familyKey = (family: DailyFamily) => family === 'antigravity' ? 'ag' : family

function hint(family: DailyFamily, mode: DailyMode, plan: DailyPlan, fresh: boolean, t: WorkbenchText): string | null {
  if (mode === 'normal') return null
  if (mode === 'main') {
    // Antigravity 有两份额度，你给它们定得不一样时不写一个数。
    const lines = new Set((family === 'antigravity' ? ['gemini', 'opus'] as const : [family]).flatMap(agent => plan.agents[agent].plan?.line ?? []))
    const [line] = lines
    return !fresh || line === undefined || lines.size > 1 ? t('daily.modeHint.mainPlain') : t('daily.modeHint.main', { line })
  }
  if (mode === 'less') return t(family === 'claude' ? 'daily.modeHint.lessClaude' : 'daily.modeHint.less')
  return t(family === 'codex' ? 'daily.modeHint.offCodex' : 'daily.modeHint.off')
}

/** 今天听谁的：一家一行，点了马上生效；不是照常的再选到什么时候恢复。 */
export function DailyModes({ plan, modes, now, fresh, disabled, onArrange, t }: {
  plan: DailyPlan
  modes: Record<DailyFamily, DailyChoice>
  now: number
  /** 额度是按现在的安排读的；刚改完还没读到时，用到剩多少先不写。 */
  fresh: boolean
  disabled: boolean
  onArrange: (family: DailyFamily, choice: DailyChoice) => void
  t: WorkbenchText
}) {
  return (
    <>
      <h2 className={css.heading}>{t('daily.section.modes')}</h2>
      <p className={`${css.sub} ${css.modesNote}`}>{t('daily.modes.note')}</p>
      {dailyFamilies.map(family => <Row key={family} {...{ family, plan, now, fresh, disabled, onArrange, t }} choice={modes[family]} />)}
    </>
  )
}

function Row({ family, choice, plan, now, fresh, disabled, onArrange, t }: {
  family: DailyFamily
  choice: DailyChoice
  plan: DailyPlan
  now: number
  /** 额度是按现在的安排读的；刚改完还没读到时，用到剩多少先不写。 */
  fresh: boolean
  disabled: boolean
  onArrange: (family: DailyFamily, choice: DailyChoice) => void
  t: WorkbenchText
}) {
  const [custom, setCustom] = useState<string | null>(null)
  const name = t(`daily.family.${familyKey(family)}` as WorkbenchKey)
  const reset = family === 'antigravity' ? plan.agents.gemini.reset ?? plan.agents.opus.reset : plan.agents[family].reset
  const { mode, until } = choice, on = mode !== 'normal'
  const morning = nextNine(now), usable = reset !== null && reset * 1000 > now
  // 他定过的时间单独列一项；就是明早 9 点或重置后的，不重复列。
  const current = choice.reset ? 'reset' : until === null || Math.abs(until - morning) < 60 ? 'morning' : 'set'
  const when = (seconds: number) => formatDayTime(seconds, now, t)
  const seg = useSlide<HTMLDivElement>('[aria-pressed="true"]')
  const pick = (next: DailyMode) => {
    setCustom(null)
    if (next === mode) return
    // 换一种用法，时间照旧；从照常改过来的，默认到明早 9 点。
    onArrange(family, next === 'normal' ? { mode: next, until: null, reset: false } : on && until !== null && until * 1000 > Date.now() ? { ...choice, mode: next } : { mode: next, until: nextNine(Date.now()), reset: false })
  }
  const setUntil = (value: string) => {
    if (value === 'custom') { setCustom(localInput(until ?? morning)); return }
    setCustom(null)
    // 选项写着几点就存几点；页面开久了、那个点已经过去时，主进程不收，会提示没改成。
    if (value === 'morning') onArrange(family, { mode, until: morning, reset: false })
    else if (value === 'reset' && reset !== null && reset * 1000 > Date.now()) onArrange(family, { mode, until: reset, reset: true })
  }
  const at = custom ? new Date(custom).getTime() / 1000 : NaN
  const good = at * 1000 > Date.now() && at * 1000 < Date.now() + LONGEST * 1000
  const text = hint(family, mode, plan, fresh, t)
  return (
    <div className={css.mode} data-daily-agent={familyKey(family)} data-daily-mode={mode}>
      <span className={css.name}><i className={css.swatch} aria-hidden="true" />{name}</span>
      <div className={css.modeSide}>
        <div className={css.modePick}>
          <div ref={seg} className={css.seg} role="group" aria-label={t('daily.modes.group', { name })}>
            {dailyModes.filter(item => family !== 'claude' || item !== 'off').map(item => (
              <button key={item} type="button" aria-pressed={item === mode} disabled={disabled} onClick={() => pick(item)}>{t(`daily.mode.${item}` as WorkbenchKey)}</button>
            ))}
          </div>
          {on && (
            <select className={css.until} aria-label={t('daily.until.label', { name })} disabled={disabled} value={custom !== null ? 'custom' : current} onChange={event => setUntil(event.target.value)}>
              {current === 'set' && until !== null && <option value="set">{t('daily.until.at', { when: when(until) })}</option>}
              <option value="morning">{t('daily.until.at', { when: when(morning) })}</option>
              {(usable || choice.reset) && <option value="reset">{t('daily.until.reset', { when: when(choice.reset && until !== null ? until : reset!) })}</option>}
              <option value="custom">{t('daily.until.custom')}</option>
            </select>
          )}
        </div>
        {on && custom !== null && (
          <div className={css.modePick}>
            <input className={css.until} type="datetime-local" aria-label={t('daily.until.pick', { name })} value={custom} min={localInput(now / 1000)} max={localInput(now / 1000 + LONGEST)} disabled={disabled} onChange={event => setCustom(event.target.value)} />
            <button type="button" className={css.btn} disabled={disabled || !good} onClick={() => { setCustom(null); onArrange(family, { mode, until: at, reset: false }) }}>{t('daily.until.set')}</button>
            {!good && <span className={`${css.sub} ${css.warn}`}>{t('daily.until.bad')}</span>}
          </div>
        )}
        {text && <p className={css.sub}>{text}</p>}
      </div>
    </div>
  )
}
