import { useEffect, useRef, useState } from 'react'
import { dailyAgents, type DailyAgent, type DailyBridge, type DailyKind, type DailyPlan as DailyPlanData } from '../../shared/daily-plan.ts'
import { complete, dailyStore, useDaily } from './daily-store.ts'
import { useVisible } from './foreground.ts'
import type { WorkbenchKey } from './locales/workbench.ts'
import type { WorkbenchText } from './WorkbenchShell.tsx'
import css from './DailyPlan.module.css'

const REFRESH_MS = 300_000
const STEP = 5

const knownKinds = new Set(['风险', '设计', '实测', '审查', '常规', '界面', '走查', '排查', '文案', '机械', '查找'])

const pad2 = (n: number) => String(n).padStart(2, '0')
const formatHM = (ms: number) => {
  const d = new Date(ms)
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function dayStart(ms: number): Date {
  const d = new Date(ms)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate())
}

function mondayStart(day: Date): number {
  const offset = (day.getDay() + 6) % 7
  return new Date(day.getFullYear(), day.getMonth(), day.getDate() - offset).getTime()
}

function formatDayTime(seconds: number, nowMs: number, t: WorkbenchText): string {
  const ms = seconds * 1000
  const time = formatHM(ms)
  const targetDay = dayStart(ms)
  const today = dayStart(nowMs)
  const diffDays = Math.round((targetDay.getTime() - today.getTime()) / 86_400_000)
  if (diffDays === 0) return t('daily.day.today', { time })
  if (diffDays === 1) return t('daily.day.tomorrow', { time })
  if (diffDays > 1 && diffDays <= 7) {
    const weekday = targetDay.getDay()
    const nextWeek = mondayStart(targetDay) > mondayStart(today)
    const key = `${nextWeek ? 'daily.nextWeekday' : 'daily.weekday'}.${weekday}` as WorkbenchKey
    return t(key, { time })
  }
  return t('daily.day.date', { m: targetDay.getMonth() + 1, d: targetDay.getDate(), time })
}

/** 换回时间：今天只写时分，不是今天带上明天或星期。 */
function formatResetTime(seconds: number, nowMs: number, t: WorkbenchText): string {
  const ms = seconds * 1000
  const diffDays = Math.round((dayStart(ms).getTime() - dayStart(nowMs).getTime()) / 86_400_000)
  return diffDays === 0 ? formatHM(ms) : formatDayTime(seconds, nowMs, t)
}

function kindLabel(kind: string, t: WorkbenchText): string {
  return knownKinds.has(kind) ? t(`daily.kind.${kind}` as WorkbenchKey) : kind
}

function targetLabel(agent: DailyAgent, inAg: boolean, t: WorkbenchText): string {
  if (inAg && (agent === 'gemini' || agent === 'opus')) {
    return t(`daily.targetInAg.${agent}` as WorkbenchKey)
  }
  return t(`daily.target.${agent}` as WorkbenchKey)
}

function isAgAgent(agent: DailyAgent): boolean {
  return agent === 'gemini' || agent === 'opus'
}

/** 把一组任务按目标去向合并成大白话短句。 */
function formatRoutes(
  items: readonly DailyKind[],
  field: 'now' | 'after',
  inAg: boolean,
  totalInGroup: number,
  t: WorkbenchText,
  forTopSummary = false,
): string {
  const grouped = new Map<DailyAgent, string[]>()
  for (const item of items) {
    const to = item[field]
    const label = kindLabel(item.kind, t)
    const list = grouped.get(to) ?? []
    if (!list.includes(label)) list.push(label)
    grouped.set(to, list)
  }
  const entries = [...grouped.entries()]
  // Antigravity 组内同时有外部去向和组内兜底时，把组内兜底排在最后方便说「其余用它的 Claude」。
  if (inAg && entries.length > 1) {
    entries.sort(([a], [b]) => Number(isAgAgent(a)) - Number(isAgAgent(b)))
  }
  const coversAll = items.length === totalInGroup
  return entries.map(([to, labels], index) => {
    const isLastRest = !forTopSummary && inAg && coversAll && entries.length > 1 && index === entries.length - 1 && isAgAgent(to) && labels.length > 1
    if (isLastRest) {
      return t('daily.who.restTarget', { target: targetLabel(to, true, t) })
    }
    const kinds = labels.join('、')
    if (to === 'claude') {
      return t(forTopSummary ? 'daily.desc.hitMovedSelf' : 'daily.who.bySelf', { kinds })
    }
    return t(forTopSummary ? 'daily.desc.hitMovedPart' : 'daily.who.byTarget', {
      kinds,
      target: targetLabel(to, inAg, t),
    })
  }).join('；')
}

/** 换了人的写现在给谁；还没换的写用完后给谁。 */
function groupDetail(groupKinds: readonly DailyKind[], inAg: boolean, t: WorkbenchText): { text: string; warn: boolean }[] {
  const moved = groupKinds.filter(item => item.now !== item.home)
  const later = groupKinds.filter(item => item.now === item.home && item.after !== item.home)
  if (!moved.length && !later.length) return [{ text: t('daily.who.noChange'), warn: false }]
  return [
    ...(moved.length ? [{ text: t('daily.who.nowPrefix', { text: formatRoutes(moved, 'now', inAg, groupKinds.length, t) }), warn: true }] : []),
    ...(later.length ? [{ text: t('daily.who.afterPrefix', { text: formatRoutes(later, 'after', inAg, groupKinds.length, t) }), warn: false }] : []),
  ]
}

function uniqueKindLabels(items: readonly DailyKind[], t: WorkbenchText): string {
  const seen: string[] = []
  for (const item of items) {
    const label = kindLabel(item.kind, t)
    if (!seen.includes(label)) seen.push(label)
  }
  return seen.join('、')
}

function isShortLow(agent: DailyAgent, left: number): boolean {
  return agent === 'claude' ? left <= 20 : left < 10
}

function isAllUnread(plan: DailyPlanData): boolean {
  return plan.id === null || dailyAgents.every(agent => plan.agents[agent].left === null)
}

export function DailyPlan({ daily, t }: { daily: DailyBridge; t: WorkbenchText }) {
  const visible = useVisible(), store = dailyStore(daily)
  const { plan, loading, readError, editing, phase, feedback } = useDaily(daily)!
  const submitting = phase === 'saving', refreshing = phase === 'refreshing'
  const [now, setNow] = useState(Date.now)
  const topActionRef = useRef<HTMLButtonElement>(null)
  const saveButtonRef = useRef<HTMLButtonElement>(null)
  const firstStepRef = useRef<HTMLButtonElement>(null)

  useEffect(() => { setNow(Date.now()) }, [plan])
  useEffect(() => store.watch(), [store])

  // 窗口可见时每 5 分钟刷新；窗口重新可见时也立刻刷新。打开时 watch 已经读过一次。
  const wasVisible = useRef(visible)
  useEffect(() => {
    if (visible && !wasVisible.current) void store.load()
    wasVisible.current = visible
    if (!visible) return
    const timer = setInterval(() => { void store.load() }, REFRESH_MS)
    return () => clearInterval(timer)
  }, [visible, store])

  // 他点了调整、不改了或提交，焦点跟到接下来能按的按钮；后台刷新引起的变化不抢焦点。
  const moveFocus = useRef(false)
  useEffect(() => {
    if (!moveFocus.current || phase !== 'idle') return
    const first = firstStepRef.current
    const target = editing ? (first && !first.disabled ? first : saveButtonRef.current) : topActionRef.current
    if (!target) return
    moveFocus.current = false
    target.focus({ preventScroll: true })
  }, [editing, phase, plan])
  const enterEdit = () => { moveFocus.current = true; store.edit(true) }
  const exitEdit = () => { moveFocus.current = true; store.edit(false) }
  const agree = () => { moveFocus.current = true; void store.agree() }

  if (loading && plan === null) {
    return (
      <section className={css.wrap} aria-live="polite" data-daily-plan="">
        <div className={css.inner}>
          <p className={css.loading}>{t('daily.loading')}</p>
        </div>
      </section>
    )
  }

  if (plan === null) {
    return (
      <section className={css.wrap} aria-live="polite" data-daily-plan="">
        <div className={css.inner}>
          <div className={css.top}>
            <div>
              <h1>{t('daily.readFailed')}</h1>
              <p>{t('daily.readFailedHint')}</p>
            </div>
          </div>
        </div>
      </section>
    )
  }

  const unread = isAllUnread(plan)
  const endText = formatDayTime(plan.end, now, t)
  const hitAgents = dailyAgents.filter(agent => plan.agents[agent].hit)
  const hitSet = new Set(hitAgents)
  const allHit = plan.agreed && dailyAgents.every(agent => plan.agents[agent].hit)
  const movedByHit = plan.kinds.filter(item => hitSet.has(item.home) && item.now !== item.home)
  const movedHomes = dailyAgents.filter(agent => movedByHit.some(item => item.home === agent))

  let heading: string
  let summary: string
  let mode: 'saving' | 'edit' | 'unread' | 'need' | 'allHit' | 'hit' | 'ok'

  if (refreshing) {
    mode = 'saving'
    heading = t('daily.title.saving')
    summary = t('daily.desc.saving')
  } else if (unread) {
    mode = 'unread'
    heading = t('daily.title.unread')
    summary = t(plan.agreed ? 'daily.desc.unread' : 'daily.readFailedHint')
  } else if (editing !== null) {
    mode = 'edit'
    heading = t('daily.title.edit')
    summary = t('daily.desc.edit')
  } else if (!plan.agreed) {
    mode = 'need'
    heading = t('daily.title.need')
    summary = t('daily.desc.need', { end: endText })
  } else if (allHit) {
    mode = 'allHit'
    heading = t('daily.title.allHit')
    summary = t('daily.desc.allHit', { end: endText })
  } else if (hitAgents.length > 0) {
    mode = 'hit'
    const names = hitAgents.map(agent => t(`daily.agentShort.${agent}` as WorkbenchKey)).join('、')
    heading = movedByHit.length > 0 ? t('daily.title.hitMoved', { names }) : t('daily.title.hitOnly', { names })
    if (movedByHit.length > 0) {
      const movedText = formatRoutes(movedByHit, 'now', false, movedByHit.length, t, true)
      const resetTimes = [...new Set(movedHomes
        .map(agent => plan.agents[agent].reset)
        .filter((value): value is number => value !== null)
        .map(sec => formatResetTime(sec, now, t)))]
      const resetSentence = resetTimes.length > 0 ? t('daily.desc.hitReset', { time: resetTimes.join('、') }) : ''
      summary = `${movedText}。${resetSentence}`
    } else {
      summary = t('daily.desc.hitOnly', { end: endText })
    }
  } else {
    mode = 'ok'
    heading = t('daily.title.ok')
    summary = t('daily.desc.ok', { end: endText })
  }

  const hasEditablePlan = dailyAgents.some(agent => plan.agents[agent].plan !== null)
  const codexKinds = plan.kinds.filter(item => item.home === 'codex')
  const agKinds = plan.kinds.filter(item => isAgAgent(item.home))
  const codexDetail = groupDetail(codexKinds, false, t)
  const agDetail = groupDetail(agKinds, true, t)

  let firstStepAssigned = false

  return (
    <section className={css.wrap} aria-live="polite" data-daily-plan="">
      <div className={css.inner}>
        {readError && !refreshing && (
          <p className={css.notice} role="status">{t('daily.readFailedStale', { time: formatHM(plan.at * 1000) })}</p>
        )}
        {feedback && (
          <p className={feedback === 'failed' ? `${css.notice} ${css.error}` : css.notice} role="status">{t(feedback === 'failed' ? 'daily.agreeFailed' : 'daily.stale')}</p>
        )}

        <div className={css.top}>
          <div>
            <h1>{heading}</h1>
            <p>{summary}</p>
          </div>
          {mode !== 'unread' && mode !== 'saving' && (
            <div className={css.acts}>
              {mode === 'edit' && (
                <>
                  <button type="button" className={css.btn} disabled={submitting} onClick={exitEdit}>{t('daily.btn.cancel')}</button>
                  <button ref={saveButtonRef} type="button" className={`${css.btn} ${css.main}`} disabled={submitting || !complete(plan, editing ?? {})} onClick={agree}>{t('daily.btn.save')}</button>
                </>
              )}
              {mode === 'need' && (
                <>
                  {hasEditablePlan && <button ref={topActionRef} type="button" className={css.btn} disabled={submitting} onClick={enterEdit}>{t('daily.btn.edit')}</button>}
                  <button ref={hasEditablePlan ? undefined : topActionRef} type="button" className={`${css.btn} ${css.main}`} disabled={submitting} onClick={agree}>{t('daily.btn.agree')}</button>
                </>
              )}
              {mode === 'allHit' && hasEditablePlan && (
                <button ref={topActionRef} type="button" className={`${css.btn} ${css.main}`} disabled={submitting} onClick={enterEdit}>{t('daily.btn.relax')}</button>
              )}
              {(mode === 'hit' || mode === 'ok') && hasEditablePlan && (
                <button ref={topActionRef} type="button" className={css.btn} disabled={submitting} onClick={enterEdit}>{t('daily.btn.edit')}</button>
              )}
            </div>
          )}
        </div>

        {!unread && (
          <>
            <h2 className={css.heading}>{t('daily.section.quota')}</h2>
            {dailyAgents.map(agent => {
              const state = plan.agents[agent]
              const itemPlan = state.plan
              const agentName = t(`daily.agent.${agent}` as WorkbenchKey)
              const line = itemPlan ? (editing?.[agent] ?? itemPlan.line) : null
              const left = state.left
              // 到过线就一直算用完，读数小幅回升不算又能用。
              const room = left !== null && line !== null ? (state.hit && editing === null ? 0 : Math.max(0, left - line)) : null
              const used = left !== null && itemPlan !== null ? Math.max(0, itemPlan.start - left) : 0
              const usedLabel = itemPlan?.renewed ? t('daily.usedRenewed') : t('daily.usedToday')
              const resetText = state.reset === null
                ? t('daily.resetNotStarted')
                : t('daily.resetAt', { when: formatDayTime(state.reset, now, t) })

              let statusLine: { text: string; warn: boolean } | null = null
              // 刚保存、还没读到新额度时，到没到线还是旧的，先不写。
              if (left !== null && itemPlan !== null && line !== null && !refreshing) {
                if (state.hit && !plan.agreed && editing === null) {
                  statusLine = { text: t('daily.hit.draft'), warn: true }
                } else if (state.hit && allHit && editing === null) {
                  statusLine = { text: t('daily.hit.all'), warn: true }
                } else if (editing !== null && room === 0) {
                  statusLine = { text: t('daily.editEmpty'), warn: true }
                } else if (state.hit && editing === null && plan.kinds.some(item => item.now === agent)) {
                  statusLine = { text: t('daily.hit.only', { kinds: uniqueKindLabels(plan.kinds.filter(item => item.now === agent), t) }), warn: true }
                } else if (state.hit && editing === null) {
                  if (agent === 'gemini' && state.reset !== null) {
                    statusLine = { text: t('daily.hit.geminiReset', { time: formatResetTime(state.reset, now, t) }), warn: true }
                  } else {
                    statusLine = { text: t(`daily.hit.${agent}` as WorkbenchKey), warn: true }
                  }
                } else if (agent === 'claude') {
                  // 正在改 Claude 时先不写：改完以后留多少，由分工脚本算。
                  const keepValue = itemPlan.keep
                  if (keepValue !== undefined && line === itemPlan.line) {
                    statusLine = left <= keepValue || (state.short !== null && isShortLow(agent, state.short.left))
                      ? { text: t('daily.claude.keepHit'), warn: true }
                      : { text: t('daily.claude.keepHint', { keep: keepValue }), warn: false }
                  }
                } else if ((plan.agreed || editing !== null) && room !== null && room <= 5) {
                  statusLine = { text: t('daily.low'), warn: true }
                }
              }

              const shortWarn = state.short !== null && isShortLow(agent, state.short.left)
                ? (state.short.reset === null
                  ? t('daily.short.noReset')
                  : t('daily.short.withReset', { time: formatHM(state.short.reset * 1000) }))
                : null

              const bindFirstStep = editing !== null && left !== null && itemPlan !== null && !firstStepAssigned
              if (bindFirstStep) firstStepAssigned = true
              const clampedLine = line !== null ? Math.max(0, Math.min(100, line)) : 0
              const todayMax = itemPlan !== null && line !== null ? Math.max(0, itemPlan.start - line) : 0
              const adviceMax = itemPlan !== null ? Math.max(0, itemPlan.start - itemPlan.advice) : 0

              return (
                <div key={agent} className={css.quota} data-daily-agent={agent}>
                  <div className={css.row}>
                    <span className={css.name}><i className={css.swatch} aria-hidden="true" />{agentName}</span>
                    {left === null ? (
                      <span className={css.sub}>{t('daily.unread')}</span>
                    ) : itemPlan === null || room === null ? (
                      <span className={css.sub}>{t('daily.noPlan')}</span>
                    ) : (
                      <span className={css.num}>{t('daily.canUse')} <b>{room}%</b></span>
                    )}
                  </div>

                  {left !== null && itemPlan !== null && line !== null && room !== null && (
                    <>
                      <div
                        className={css.bar}
                        role="img"
                        aria-label={t('daily.barLabel', { name: agentName, left, usedLabel, used, line })}
                      >
                        <span className={css.keep} style={{ width: `${Math.min(clampedLine, left)}%` }} />
                        <span className={css.can} style={{ left: `${clampedLine}%`, width: `${room}%` }} />
                        <span className={css.used} style={{ left: `${left}%`, width: `${Math.min(used, Math.max(0, 100 - left))}%` }} />
                        <span className={css.tick} style={{ left: `calc(${clampedLine}% - 1px)` }} />
                      </div>
                      <div className={`${css.row} ${css.sub}`}>
                        <span>
                          {t('daily.lineSummary', { left, line })}
                          {used > 0 ? t('daily.usedSuffix', { label: usedLabel, used }) : ''}
                        </span>
                        <span>{resetText}</span>
                      </div>
                    </>
                  )}

                  {left !== null && itemPlan === null && (
                    <div className={`${css.row} ${css.sub}`}>
                      <span>{t('daily.leftOnly', { left })}</span>
                      <span>{resetText}</span>
                    </div>
                  )}

                  {statusLine && (
                    <div className={statusLine.warn ? `${css.sub} ${css.warn}` : css.sub}>{statusLine.text}</div>
                  )}
                  {shortWarn && (
                    <div className={`${css.sub} ${css.warn}`}>{shortWarn}</div>
                  )}

                  {editing !== null && left !== null && itemPlan !== null && line !== null && (
                    <div className={css.step}>
                      <button
                        ref={bindFirstStep ? firstStepRef : undefined}
                        type="button"
                        className={`${css.btn} ${css.stepBtn}`}
                        aria-label={t('daily.btn.less', { name: agentName })}
                        disabled={submitting || todayMax <= 0}
                        onClick={() => store.step(agent, -STEP)}
                      >−</button>
                      <output className={css.stepOutput}>{t('daily.step.max', { n: todayMax })}</output>
                      <button
                        type="button"
                        className={`${css.btn} ${css.stepBtn}`}
                        aria-label={t('daily.btn.more', { name: agentName })}
                        disabled={submitting || Math.min(line, itemPlan.start) <= 0}
                        onClick={() => store.step(agent, STEP)}
                      >＋</button>
                      {line !== itemPlan.advice && (
                        <span className={css.sub}>{t('daily.step.advice', { n: adviceMax })}</span>
                      )}
                    </div>
                  )}
                </div>
              )
            })}

            <div className={`${css.legend} ${css.sub}`}>
              <span className={css.legendItem}><i className={`${css.legendBox} ${css.legendCan}`} aria-hidden="true" />{t('daily.key.can')}</span>
              <span className={css.legendItem}><i className={`${css.legendBox} ${css.used}`} aria-hidden="true" />{t('daily.key.used')}</span>
              <span className={css.legendItem}><i className={`${css.legendBox} ${css.keep}`} aria-hidden="true" />{t('daily.key.keep')}</span>
            </div>
          </>
        )}

        {editing === null && (
          <>
            <h2 className={css.heading}>{t('daily.section.who')}</h2>
            <div className={css.who} data-daily-agent="claude">
              <span className={css.name}><i className={css.swatch} aria-hidden="true" />{t('daily.family.claude')}</span>
              <p>{t('daily.who.claude')}</p>
            </div>
            {codexKinds.length > 0 && (
              <div className={css.who} data-daily-agent="codex">
                <span className={css.name}><i className={css.swatch} aria-hidden="true" />{t('daily.family.codex')}</span>
                <p>
                  {uniqueKindLabels(codexKinds, t)}
                  {!allHit && !unread && !refreshing && codexDetail.map(({ text, warn }) => <span key={text} className={warn ? `${css.detail} ${css.sub} ${css.warn}` : `${css.detail} ${css.sub}`}>{text}</span>)}
                </p>
              </div>
            )}
            {agKinds.length > 0 && (
              <div className={css.who} data-daily-agent="ag">
                <span className={css.name}><i className={css.swatch} aria-hidden="true" />{t('daily.family.ag')}</span>
                <p>
                  {uniqueKindLabels(agKinds, t)}
                  {!allHit && !unread && !refreshing && agDetail.map(({ text, warn }) => <span key={text} className={warn ? `${css.detail} ${css.sub} ${css.warn}` : `${css.detail} ${css.sub}`}>{text}</span>)}
                </p>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  )
}
