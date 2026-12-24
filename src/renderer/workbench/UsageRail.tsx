import { InstallLink } from './InstallLink.tsx'
import { MinuteText, useMinuteValue } from './monitor/minute.ts'
import { useForeground } from './foreground.ts'
import { Fragment, useEffect, useRef, useState, type ComponentProps, type MutableRefObject } from 'react'
import type { MonitorAgent, MonitorQuota, MonitorUsageSnapshot, MonitorUsageSource } from './monitor/model.ts'
import { USAGE_STALE_MS, usageStale, type ReportUsageAlerts } from '../../shared/usage-alerts.ts'
import { shownRunOut, windowTimeLeft } from '../../shared/usage-forecast.ts'
import { quotaCardStale, quotaSlots, usageAlertReport, usageStatus, type QuotaWindow } from './monitor/usage-alerts.ts'
import { agentKey, dispatchSources } from './MonitorSettings.tsx'
import type { WorkbenchShellProps, WorkbenchText } from './WorkbenchShell.tsx'
import type { ApiCredit, ApiCreditProvider, ApiCreditState } from '../../shared/api-credits.ts'
import { isEscape } from './monitor/keys.ts'
import css from './WorkbenchShell.module.css'

const MINUTE = 60_000
/** Columns in the daily chart; the last one is today. */
const HISTORY_DAYS = 30
export function usageLocale(language: string): string | undefined {
  if (!language) return undefined
  const tag = language.replace(/^zh-yue(?=-|$)/iu, 'yue')
  try { return Intl.NumberFormat.supportedLocalesOf(tag)[0] }
  catch (error) {
    if (error instanceof RangeError) return undefined
    throw error
  }
}

export function tokenCount(value: number, locale: string | undefined, partial = false): string {
  const count = new Intl.NumberFormat(locale, {
    notation: 'compact', maximumFractionDigits: 1, roundingMode: partial ? 'floor' : 'halfExpand',
  }).format(value)
  return partial ? `≥${count}` : count
}

/** Cents under 100, whole units above, so small amounts never read as zero. */
function price(amount: number, currency: string, locale: string | undefined): string {
  const digits = Math.abs(amount) < 100 ? 2 : 0
  return new Intl.NumberFormat(locale, { style: 'currency', currency, currencyDisplay: 'narrowSymbol', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(amount)
}

/** 美元金额：整数不带小数（$50），其余保留到分（$12.50）；不到一分的写成 <$0.01，不显示成 $0。 */
function dollars(amount: number, locale: string | undefined): string {
  const format = (value: number, digits: number) => new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value)
  if (amount !== 0 && Math.abs(amount) < 0.005) return amount > 0 ? `<${format(0.01, 2)}` : format(0, 0)
  return format(amount, Number.isInteger(Math.round(amount * 100) / 100) ? 0 : 2)
}

const API_PROVIDERS: readonly ApiCreditProvider[] = ['openai', 'anthropic', 'google']
const API_STATE_TEXT = {
  low: 'monitor.apiCreditLow', stopped: 'monitor.apiCreditStopped', exhausted: 'monitor.apiCreditExhausted',
  expired: 'monitor.apiCreditExpired', unset: 'monitor.apiCreditUnset',
} as const satisfies Record<Exclude<ApiCreditState, 'ok'>, string>

/** 三家 API 赠送额度，每家一张卡；只用随用量快照传进来的数据。没有数据时整组不出现。 */
function ApiCreditCards({ credits, t, locale }: { credits: readonly ApiCredit[] | undefined; t: WorkbenchText; locale: string | undefined }) {
  const cards = API_PROVIDERS.flatMap(provider => credits?.find(credit => credit.provider === provider) ?? [])
  if (!cards.length) return null
  return <div role="group" aria-label={t('monitor.apiCreditsTitle')}>
    <div className={css.usageApiHead} aria-hidden="true">{t('monitor.apiCreditsTitle')}</div>
    {cards.map((credit) => {
      const unset = credit.state === 'unset'
      const status = credit.state === 'ok' ? undefined : t(API_STATE_TEXT[credit.state])
      const level = credit.state === 'low' ? 'warn' : credit.state === 'ok' || unset ? undefined : 'danger'
      const date = /^\d{4}-(\d{2}-\d{2})$/u.exec(credit.expires ?? '')?.[1]
      const { leftUSD, grantUSD } = credit
      const share = leftUSD !== undefined && grantUSD !== undefined && grantUSD > 0 ? Math.min(100, Math.max(0, leftUSD / grantUSD * 100)) : undefined
      // 没有余额就不写金额，免得总额被看成剩余。
      const value = leftUSD === undefined ? '' : [leftUSD, grantUSD].flatMap(amount => amount === undefined ? [] : [dollars(amount, locale)]).join(' / ')
      return <div key={credit.provider} className={css.usageCard} data-provider={credit.provider} data-state={credit.state}>
        <span className={css.usageCardHead}>
          <span className={css.usageTag}>{t(`monitor.apiCredit.${credit.provider}`)}</span>
          {!unset && credit.state !== 'expired' && date && <span className={css.usageRun}>{t('monitor.apiCreditExpires', { date })}</span>}
        </span>
        {unset ? <span className={css.usageApiNote}>{status}</span> : <>
          <span className={css.usageQuota} data-level={level}>
            <span className={css.usageQuotaLabel}>{t('monitor.apiCreditLeft')}</span>
            {share !== undefined && <span className={css.usageGauge}><i style={{ width: `${share}%` }} /></span>}
            {value && <span className={css.usageQuotaValue}>{value}</span>}
            {status && <span className={css.usageShort}>▲ {status}</span>}
          </span>
          <span className={css.usageApiNote}>{credit.hermesUSD > 0
            ? t('monitor.apiCreditSpentHermes', { n: dollars(credit.spentUSD, locale), hermes: dollars(credit.hermesUSD, locale) })
            : t('monitor.apiCreditSpent', { n: dollars(credit.spentUSD, locale) })}</span>
        </>}
      </div>
    })}
  </div>
}

function dayKeyOf(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function clock(at: number, locale: string | undefined): string {
  return new Date(at).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
}

function span(ms: number, t: WorkbenchText): string {
  const minutes = Math.max(0, Math.floor(ms / MINUTE)); const hours = Math.floor(minutes / 60)
  if (minutes < 60) return t('monitor.usageMinutes', { m: minutes })
  if (hours < 24) return t('monitor.usageHours', { h: hours, m: minutes % 60 })
  return t('monitor.usageDays', { d: Math.floor(hours / 24), h: hours % 24 })
}

/** How long ago, to the largest whole unit: the foot has room for one. */
function ago(ms: number, t: WorkbenchText): string {
  const minutes = Math.max(0, Math.floor(ms / MINUTE))
  if (minutes < 60) return t('monitor.usageAgeMinutes', { n: minutes })
  if (minutes < 1440) return t('monitor.usageAgeHours', { n: Math.floor(minutes / 60) })
  return t('monitor.usageAgeDays', { n: Math.floor(minutes / 1440) })
}

/** A moment as today, tomorrow or a date, with its time. A date gets a leading space so it can follow a word directly. */
function moment(at: number, now: number, t: WorkbenchText, locale: string | undefined): string {
  const day = new Date(at); const today = new Date(now); const time = clock(at, locale)
  if (dayKeyOf(day) === dayKeyOf(today)) return t('monitor.usageDayToday', { time })
  if (dayKeyOf(day) === dayKeyOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1))) return t('monitor.usageDayTomorrow', { time })
  return ` ${day.getMonth() + 1}/${day.getDate()} ${time}`
}

/**
 * Thirty chart columns ending today, in one unit: tokens when any day has them, otherwise estimated cost.
 * @returns each day's value in that unit, null where the day has none (zero is a value);
 * the first recorded day when the record starts inside the chart; and today's row.
 */
export function dailyHistory(daily: MonitorUsageSource['daily'], now: number) {
  const today = new Date(now)
  const rows = new Map((daily ?? []).map(row => [row.dayKey, row]))
  const keys = Array.from({ length: HISTORY_DAYS }, (_, index) =>
    dayKeyOf(new Date(today.getFullYear(), today.getMonth(), today.getDate() - (HISTORY_DAYS - 1 - index))))
  // The unit is chosen from the days on the chart, so a day that has slid out after midnight cannot blank it.
  const visible = keys.map(key => rows.get(key))
  const unit: 'tokens' | 'cost' = visible.some(row => row?.tokens !== undefined) || !visible.some(row => row?.costUSD !== undefined) ? 'tokens' : 'cost'
  const days = visible.map(row => (unit === 'tokens' ? row?.tokens : row?.costUSD) ?? null)
  const first = days.findIndex(value => value !== null)
  return { days, unit, since: first > 0 ? keys[first] : undefined, today: rows.get(keys[HISTORY_DAYS - 1]!) }
}

/**
 * What one provider used today. Tokens come from CodexBar's row for today, else from the local measurement
 * for today, which is a lower bound; a local figure for another day is not today's.
 */
export function usageToday(value: MonitorUsageSource | undefined, now: number): { tokens?: number; partial: boolean; costUSD?: number } {
  const key = dayKeyOf(new Date(now))
  const row = value?.daily?.find(day => day.dayKey === key)
  const local = value?.todayKey === key ? value.todayTokens : undefined
  const tokens = row?.tokens ?? local
  return { ...(tokens !== undefined && { tokens }), partial: row?.tokens === undefined && local !== undefined,
    ...(row?.costUSD !== undefined && { costUSD: row.costUSD }) }
}

function DailyBars({ days }: { days: readonly (number | null)[] }) {
  const width = 120; const height = 14; const step = width / days.length
  const peak = Math.max(0, ...days.map(value => value ?? 0))
  return <svg className={css.usageBars} viewBox={`0 0 ${width} ${height}`} height={height} preserveAspectRatio="none" aria-hidden="true">
    {days.map((value, index) => {
      const bar = value && peak > 0 ? Math.max(1, value / peak * height) : 1
      return <rect key={index} data-day={value === null ? 'none' : value === 0 ? 'zero' : index === days.length - 1 ? 'today' : 'past'}
        x={(index * step).toFixed(2)} y={(height - bar).toFixed(2)} width={(step - 1.2).toFixed(2)} height={bar.toFixed(2)} />
    })}
  </svg>
}

type UsageSampleProps = {
  usage: MonitorUsageSnapshot | undefined
  useMonitor?: WorkbenchShellProps['useMonitor']
  reportUsageAlerts?: ReportUsageAlerts | undefined
  agents: readonly MonitorAgent[]
  now: number
}

function QuotaMarker({ quota, now, title }: { quota: MonitorQuota; now: number; title: string }) {
  const left = useMinuteValue(now, at => windowTimeLeft(quota, at))
  return <b style={{ left: `${left}%` }} title={title} />
}

function UsageCardButton({ label, now, ...props }: ComponentProps<'button'> & { label: (at: number) => string; now: number }) {
  return <button {...props} aria-label={useMinuteValue(now, label)} />
}

/** 窗口的显示快照冻结后，仍按最新采样核对额度提醒。 */
function UsageAlerts({ useMonitor, usage, agents, now, reportUsageAlerts, lastWidgetAt }: UsageSampleProps & {
  lastWidgetAt: MutableRefObject<number | undefined>
}) {
  const hasSnapshot = useRef(false)
  const sample = useMonitor ? useMonitor(view => view.usage) : usage
  useEffect(() => {
    const report = () => {
      const at = useMonitor ? Date.now() : now
      const freshness = usageStatus(sample, at, lastWidgetAt.current)
      if (!freshness.pending && freshness.updatedAt !== undefined) hasSnapshot.current = true
      if (hasSnapshot.current) lastWidgetAt.current = freshness.widgetAt
      if (!reportUsageAlerts) return
      const cards = dispatchSources.filter(agent => agents.includes(agent)).map(agent => ({ agent, slots: quotaSlots(sample?.[agent], at) }))
      const report = hasSnapshot.current ? usageAlertReport(freshness, cards) : 'withdraw-stale'
      void reportUsageAlerts(report).catch(() => {})
    }
    report()
    window.addEventListener('monitor-usage-sampled', report)
    return () => window.removeEventListener('monitor-usage-sampled', report)
  }, [reportUsageAlerts, lastWidgetAt, agents, sample, now, useMonitor])
  useEffect(() => () => { void reportUsageAlerts?.('withdraw-stale').catch(() => {}) }, [reportUsageAlerts])
  return null
}

/**
 * Provider quota, pace and daily use in the rail. Each card filters the board to its provider.
 * Compact windows keep three lowest-share readings in the rail and open the cards on demand.
 */
export function UsageRail({ useMonitor, usage: initialUsage, t, now: presentedAt, agents, running, filter, onFilter, reportUsageAlerts }: UsageSampleProps & {
  t: WorkbenchText
  /** Sessions currently running per provider. */
  running: Readonly<Record<MonitorAgent, number>>
  filter: 'all' | MonitorAgent
  /** Receives the provider of a clicked card, or 'all' when the active card is clicked again. */
  onFilter: (next: 'all' | MonitorAgent) => void
}) {
  const foreground = useForeground()
  const previous = useRef(initialUsage)
  const usage = useMonitor ? useMonitor(view => foreground ? view.usage : previous.current) : initialUsage
  useEffect(() => { previous.current = usage }, [usage])
  const [, refreshDeadline] = useState(0)
  const now = useMonitor && foreground ? Date.now() : presentedAt
  useEffect(() => {
    if (!foreground || !useMonitor || !usage) return
    let next = new Date(now).setHours(24, 0, 0, 0)
    const due = (at?: number) => { if (at !== undefined && at > now) next = Math.min(next, at) }
    for (const agent of dispatchSources) {
      const source = usage[agent]
      if (source?.creditsObservedAt) due(source.creditsObservedAt + USAGE_STALE_MS + 1)
      for (const slot of quotaSlots(source, now)) {
        if (slot.state !== 'live') continue
        due(slot.quota.observedAt + USAGE_STALE_MS + 1)
        due(slot.quota.resetsAt)
        if (slot.forecast.state === 'short') due(Math.ceil(slot.forecast.runsOutAt))
      }
    }
    if (usage.widgetQuotaAt) due(usage.widgetQuotaAt + USAGE_STALE_MS + 1)
    if (usage.lastLogQuotaAt) due(usage.lastLogQuotaAt + USAGE_STALE_MS + 1)
    if (usage.widgetUpdatedAt) due(usage.widgetUpdatedAt + USAGE_STALE_MS + 1)
    const timer = setTimeout(() => refreshDeadline(Date.now()), next - now)
    return () => clearTimeout(timer)
  }, [foreground, useMonitor, usage, now])
  const [open, setOpen] = useState(false)
  const toggle = useRef<HTMLButtonElement>(null)
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const closeOnHide = () => { if (document.hidden) setOpen(false) }
    document.addEventListener('visibilitychange', closeOnHide)
    return () => document.removeEventListener('visibilitychange', closeOnHide)
  }, [])
  useEffect(() => {
    if (!open) return
    const key = (event: globalThis.KeyboardEvent) => { if (isEscape(event)) { setOpen(false); toggle.current?.focus() } }
    const click = (event: globalThis.MouseEvent) => { if (root.current && event.target instanceof Node && !root.current.contains(event.target)) setOpen(false) }
    document.addEventListener('keydown', key); document.addEventListener('mousedown', click)
    return () => { document.removeEventListener('keydown', key); document.removeEventListener('mousedown', click) }
  }, [open])
  const locale = usageLocale(document.documentElement.lang)
  const lastWidgetAt = useRef<number>()
  const freshness = usageStatus(usage, now, lastWidgetAt.current)
  const { pending, updatedAt, allStale, source, staleSource } = freshness
  const windowName = (window: QuotaWindow) => window === 'fiveHour' ? t('monitor.usageFiveHour') : window === 'week' ? t('monitor.usageWeek')
    : window === undefined ? ''
      : window % 1440 === 0 ? t('monitor.usageWindowDays', { n: window / 1440 })
        : window % 60 === 0 ? t('monitor.usageWindowHours', { n: window / 60 }) : t('monitor.usageWindowMinutes', { n: window })
  const amount = (today: ReturnType<typeof usageToday>) => today.tokens !== undefined ? tokenCount(today.tokens, locale, today.partial)
    : today.costUSD !== undefined ? price(today.costUSD, 'USD', locale) : undefined
  const sources = dispatchSources.map(agent => ({ agent, name: t(agentKey(agent)), value: usage?.[agent], today: usageToday(usage?.[agent], now) }))
  const enabledSources = sources.filter(source => agents.includes(source.agent))
  const cards = enabledSources.map(({ agent, name, value, today }) => {
    const slots = quotaSlots(value, now)
    const credits = agent === 'codex' && value?.creditsRemaining !== undefined
      ? value.creditsRemaining.toLocaleString(locale, { maximumFractionDigits: 0, signDisplay: 'never' }) : undefined
    const creditsNote = credits !== undefined && value?.creditsObservedAt !== undefined && usageStale(value.creditsObservedAt, now)
      ? t('monitor.usageCardStale', { when: moment(value.creditsObservedAt, now, t, locale) }) : undefined
    const history = dailyHistory(value?.daily, now)
    const live = slots.filter(slot => slot.state === 'live')
    const lowest = live.reduce<typeof live[number] | undefined>((low, slot) => !low || slot.left < low.left ? slot : low, undefined)
    const stale = quotaCardStale(slots, updatedAt, now)
    const staleNote = !allStale && live.some(slot => slot.stale)
      ? t('monitor.usageCardStale', { when: moment(Math.min(...live.filter(slot => slot.stale).map(slot => slot.quota.observedAt)), now, t, locale) }) : undefined
    const total = value?.tokens === undefined ? undefined
      : t(value.tokenScope === 'last30days' ? 'monitor.usageThirtyTotal' : 'monitor.usageObserved', { n: tokenCount(value.tokens, locale, value.partial) })
    const estimate = value?.cost?.scope === 'last30days' ? t('monitor.usageEstimate', { price: price(value.cost.amount, value.cost.currency, locale) }) : undefined
    const rows = slots.map((slot) => {
      const window = windowName(slot.window)
      if (slot.state !== 'live') {
        const note = t(slot.state !== 'missing' ? 'monitor.usageExpired' : pending ? 'monitor.usageReading' : 'monitor.usageNotProvided')
        const spoken = t('monitor.usageCardMissing', { window, state: note })
        return { slot, window, note, spoken: () => spoken }
      }
      const { resetsAt } = slot.quota
      const reset = (at: number) => resetsAt === undefined ? undefined : t('monitor.usageResetIn', { time: span(resetsAt - at, t) })
      const remaining = slot.group ? Number(slot.left.toFixed(1)) : Math.round(slot.left)
      const warning = !slot.stale && slot.group && slot.left === 0 ? t('monitor.usageExhausted') : slot.forecast.state === 'short' ? t('monitor.usageRunsOut', { when: moment(shownRunOut(slot.forecast.runsOutAt, now, resetsAt ?? Infinity), now, t, locale) })
        : slot.forecast.state === 'exhausted' ? t('monitor.usageExhausted')
          : slot.forecast.state === 'overdue' ? t('monitor.usageMaybeOut') : undefined
      const description = t('monitor.usageCardRemaining', { window, n: remaining })
      return { slot, window, note: reset(now), warning, remaining,
        spoken: (at: number) => [description, reset(at), warning].filter(Boolean).join('，') }
    })
    const recorded = history.days.filter(value => value !== null)
    const unitCount = (value: number) => history.unit === 'tokens' ? t('monitor.usageTokens', { n: tokenCount(value, locale) }) : price(value, 'USD', locale)
    const since = history.since && `${Number(history.since.slice(5, 7))}/${Number(history.since.slice(8))}`
    const period = !recorded.length ? t(pending ? 'monitor.usageReading' : 'monitor.usageNoDaily')
      : since ? t(history.unit === 'cost' ? 'monitor.usageSinceCost' : 'monitor.usageSince', { date: since })
        : t(history.unit === 'cost' ? 'monitor.usageThirtyDaysCost' : 'monitor.usageThirtyDays')
    const todayText = amount(today)
    const failed = value?.state === 'error'
    const details = [credits && t('monitor.usageCardCredits', { n: credits }), creditsNote,
      staleNote ?? (stale && t('monitor.usageStaleHead')), failed && t('monitor.usageError'),
      todayText && t('monitor.usageCardToday', { n: todayText }), total, estimate,
      recorded.length > 0 && t('monitor.usageBarsSummary', { days: recorded.length, peak: unitCount(Math.max(...recorded)) }),
      t('monitor.usageCardRunning', { n: running[agent] })].filter(Boolean).join('，')
    const label = (at: number) => [name, ...rows.map(row => [row.slot.group, row.spoken(at)].filter(Boolean).join(' ')), details].filter(Boolean).join('，')
    return { agent, name, slots, rows, credits, creditsNote, history, period, todayText, lowest, stale, staleNote, total, estimate, failed, label }
  })
  // Today's total covers every provider, shown or not. A provider without today's tokens or cost makes it a subtotal.
  const counted = sources.filter(source => source.today.tokens !== undefined || source.today.costUSD !== undefined)
  const missing = counted.length ? sources.filter(source => source.today.tokens === undefined || source.today.costUSD === undefined) : []
  const todayTokens = counted.reduce<number | undefined>((sum, { today }) => today.tokens === undefined ? sum : (sum ?? 0) + today.tokens, undefined)
  const todayCost = counted.reduce<number | undefined>((sum, { today }) => today.costUSD === undefined ? sum : (sum ?? 0) + today.costUSD, undefined)
  const todayTotal = [todayTokens !== undefined && tokenCount(todayTokens, locale, counted.some(source => source.today.partial)),
    todayCost !== undefined && price(todayCost, 'USD', locale)].filter(Boolean).join(' · ')
  const missingApp = usage?.widgetState === 'not-installed'
  const localUsage = enabledSources.some(({ value }) => value && (value.tokens !== undefined || value.todayTokens !== undefined ||
    value.cost !== undefined || value.quotas?.length || value.daily?.length))
  const installOnly = missingApp && !localUsage && !cards.some(card => card.failed)
  const hasWidgetTime = usage?.widgetUpdatedAt !== undefined || freshness.widgetAt !== undefined
  const permission = usage?.widgetState === 'pending' && !hasWidgetTime
  const status = pending ? t('monitor.usagePending') : updatedAt === undefined ? t('monitor.usageNoData') : undefined
  return <div className={css.usageRoot} ref={root}>
    <UsageAlerts lastWidgetAt={lastWidgetAt} useMonitor={useMonitor} usage={usage} now={now} agents={agents} reportUsageAlerts={reportUsageAlerts} />
    <div className={css.usageMinis}>
      {cards.map((card) => {
        const label = card.lowest ? t('monitor.usageMini', { name: card.name, n: Math.round(card.lowest.left) }) : t('monitor.usageMiniNone', { name: card.name })
        const full = card.lowest && card.stale ? t('monitor.usageMiniStale', { label }) : label
        return <span key={card.agent} className={css.usageMini} role="img" data-agent={card.agent} data-level={card.lowest?.level} data-stale={card.stale ? '' : undefined}
          aria-label={full} title={full}>
          <b>{card.name.slice(0, 2)}</b><span>{card.lowest ? `${Math.round(card.lowest.left)}%` : '—'}</span>
        </span>
      })}
    </div>
    <button type="button" ref={toggle} className={css.usageToggle} aria-expanded={open} aria-label={open ? t('monitor.usageClose') : t('monitor.usageTitle')} onClick={() => setOpen(!open)}>{t('monitor.usageHeading')}</button>
    <div className={css.usagePanel} role="group" data-open={open ? '' : undefined} aria-label={t('monitor.usageTitle')}>
      <div className={css.usageHead}>
        <b>{t('monitor.usageHeading')}</b>
        {!installOnly && !permission && <span>{status ?? (allStale ? t('monitor.usageStaleHead') : t('monitor.usageUpdated', { time: clock(updatedAt!, locale) }))}</span>}
      </div>
      {permission && <p className={css.usageNote}>{t('monitor.codexBarPermission')}</p>}
      {missingApp && <div className={css.usageNote}>
        {installOnly && <><strong>{t('monitor.codexBarMissing')}</strong><p>{t('monitor.codexBarHelp')}</p></>}
        <InstallLink href="https://github.com/steipete/CodexBar">{t(installOnly ? 'monitor.codexBarDownload' : 'monitor.codexBarLocal')}</InstallLink>
      </div>}
      {staleSource && updatedAt !== undefined && <p className={css.usageStale} data-usage-stale="">! <MinuteText now={now} format={at => t(staleSource === 'codexbar' ? 'monitor.usageStaleNote' : 'monitor.usageStaleNoteLogs', { when: moment(updatedAt, at, t, locale), age: span(at - updatedAt, t) })} /></p>}
      {(!installOnly || Boolean(usage?.apiCredits?.length)) && <div className={css.usageCards}>
        {!installOnly && cards.map(card => <UsageCardButton key={card.agent} type="button" className={css.usageCard} data-agent={card.agent} data-stale={card.stale ? '' : undefined}
          aria-pressed={filter === card.agent} label={card.label} now={now} onClick={() => onFilter(filter === card.agent ? 'all' : card.agent)}>
          <span className={css.usageCardHead}>
            <span className={css.usageTag}><i className={css.agentMark} aria-hidden="true" />{card.name}</span>
            <span className={css.usageRun} data-on={running[card.agent] > 0 ? '' : undefined}>{t('monitor.summary.running', { n: running[card.agent] })}</span>
          </span>
          {card.rows.map(({ slot, window, note, warning, remaining }) => <Fragment key={slot.key}>
            <span className={css.usageQuota} data-window={slot.key} data-level={slot.state === 'live' ? slot.level : undefined}>
              {slot.group && (slot.window === 'fiveHour' || slot.key.startsWith('ungrouped:')) && <strong className={css.usageQuotaGroup}>{slot.group}</strong>}
              <span className={css.usageQuotaLabel}>{window || t('monitor.usageWindowUnknown')}</span>
              {slot.state === 'live' && <>
                <span className={css.usageGauge}>
                  <i style={{ width: `${slot.left}%` }} />
                  {slot.timeLeft !== undefined && <QuotaMarker quota={slot.quota} now={now} title={t('monitor.usageMarker')} />}
                </span>
                <span className={css.usageQuotaValue}>{t('monitor.usageLeft', { n: remaining })}</span>
              </>}
              {note && <span className={css.usageQuotaNote}>{slot.state === 'live' && slot.quota.resetsAt !== undefined
                ? <MinuteText now={now} format={at => t('monitor.usageResetIn', { time: span(slot.quota.resetsAt! - at, t) })} /> : note}</span>}
              {warning && <span className={css.usageShort}>▲ {warning}</span>}
            </span>
            {slot.window === 'week' && card.credits !== undefined && <span className={css.usageQuota}>
              <span className={css.usageQuotaLabel}>{t('monitor.usageCredits')}</span>
              <span className={css.usageQuotaValue}>{card.credits}</span>
              {card.creditsNote && <span className={css.usageFailed}>{card.creditsNote}</span>}
            </span>}
          </Fragment>)}
          {card.staleNote && <span className={css.usageFailed}>{card.staleNote}</span>}
          {card.failed && <span className={css.usageFailed}>{t('monitor.usageError')}</span>}
          <span className={css.usageHistory}>
            <DailyBars days={card.history.days} />
            <span className={css.usageHistoryLine}>
              <span>{card.period}</span>
              <span>{t('monitor.usageToday')} <em>{card.todayText ?? '—'}</em></span>
            </span>
          </span>
          {(card.total || card.estimate) && <span className={css.usageTotals}>{[card.total, card.estimate].filter(Boolean).join(' · ')}</span>}
        </UsageCardButton>)}
        <ApiCreditCards credits={usage?.apiCredits} t={t} locale={locale} />
      </div>}
      {!installOnly && <div className={css.usageFoot}>
        <div><span>{t(missing.length ? 'monitor.usageSubtotal' : 'monitor.usageTodayTotal')}</span><b>{todayTotal || '—'}</b></div>
        {missing.length > 0 && !pending && <p data-usage-missing="">{t('monitor.usageMissing', { names: missing.map(source => source.name).join('、') })}</p>}
        <div>
          <span className={css.usageSignal} data-state={pending ? undefined : updatedAt === undefined || allStale ? 'off' : 'on'}>
            {t(missingApp || source === 'logs' ? 'monitor.usageSourceLogs' : 'monitor.usageSource')}</span>
          {!permission && <span>{updatedAt === undefined || (pending && !hasWidgetTime) ? status : <MinuteText now={now} format={at => t('monitor.usageAgo', { time: clock(updatedAt, locale), age: ago(at - updatedAt, t) })} />}</span>}
        </div>
      </div>}
    </div>
  </div>
}
