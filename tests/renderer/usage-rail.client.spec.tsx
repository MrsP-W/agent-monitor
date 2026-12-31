// @vitest-environment jsdom
import { MarkdownDelegateProvider } from '../../src/renderer/primitives/markdown/MarkdownDelegate.tsx'
import { readFileSync } from 'node:fs'
import { parseWidgetSnapshot } from '../../src/main/monitor-usage.ts'
import { act, cleanup, fireEvent, render, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { dispatchSources } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { dailyHistory, usageToday, UsageRail } from '../../src/renderer/workbench/UsageRail.tsx'
import { quotaSlots } from '../../src/renderer/workbench/monitor/usage-alerts.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import type { MonitorAgent, MonitorUsageSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import type { WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { ApiCredit } from '../../src/shared/api-credits.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/g,
  (match, name: string) => params && name in params ? String(params[name]) : match)
const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const now = new Date(2026, 11, 4, 18, 44).getTime()
const idle = { codex: 0, claude: 0, antigravity: 0 }
const dayKey = (at: number) => { const d = new Date(at); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}` }
const quota = (usedPercent: number, windowMinutes: number, resetIn: number, observedAt = now) =>
  ({ source: 'codexbar', observedAt, usedPercent, windowMinutes, resetsAt: now + resetIn }) as const

function mount(usage: MonitorUsageSnapshot | undefined, props: Partial<Parameters<typeof UsageRail>[0]> = {}, language = 'zh-CN') {
  vi.spyOn(document.documentElement, 'lang', 'get').mockReturnValue(language)
  const view = render(<UsageRail usage={usage} t={t} now={now} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} {...props} />)
  const panel = within(view.getByRole('group', { name: zh['monitor.usageTitle'] }))
  const card = (agent: MonitorAgent) => view.container.querySelector<HTMLButtonElement>(`button[data-agent="${agent}"]`)!
  return { view, panel, card }
}

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('orders the cards as the dispatch center does and names them without numbers', () => {
  const { view } = mount({})
  const cards = [...view.container.querySelectorAll('button[data-agent]')]
  expect(cards.map(card => card.getAttribute('data-agent'))).toEqual(['codex', 'antigravity', 'claude'])
  expect(cards.map(card => card.firstElementChild!.firstElementChild!.textContent)).toEqual(['Codex', 'Antigravity', 'Claude Code'])
  expect([...view.getAllByRole('img')].map(mini => mini.textContent)).toEqual(['Co—', 'An—', 'Cl—'])
})

it('leaves out the card of a provider that is switched off', () => {
  const { view } = mount({}, { agents: ['codex', 'claude'] })
  expect([...view.container.querySelectorAll('button[data-agent]')].map(card => card.firstElementChild!.firstElementChild!.textContent))
    .toEqual(['Codex', 'Claude Code'])
})

it('shows both windows of every provider, with what is missing said plainly', () => {
  const { card } = mount({
    widgetUpdatedAt: now - 4 * MINUTE,
    codex: { quotas: [quota(51, 10080, 5 * DAY + 20 * HOUR + 43 * MINUTE)] },
    claude: { quotas: [quota(57, 300, 46 * MINUTE), quota(17, 10080, 6 * DAY)] },
    antigravity: { quotas: [quota(20, 300, -1), quota(10, 300, -HOUR)] },
  }, { running: { codex: 0, claude: 2, antigravity: 0 } })
  const row = (agent: MonitorAgent, window: string) => card(agent).querySelector(`[data-window="${window}"]`)!
  expect(row('codex', 'fiveHour').textContent).toBe('5 小时未提供')
  expect(row('codex', 'week').textContent).toContain('49%')
  expect(row('codex', 'week').textContent).toContain('5 天 20 小时后重置')
  expect(row('claude', 'fiveHour').textContent).toContain('43%')
  expect(row('claude', 'fiveHour').textContent).toContain('46 分后重置')
  expect(row('claude', 'week').textContent).toContain('本周剩 83%6 天后重置')
  expect(row('antigravity', 'fiveHour').textContent).toBe('5 小时已过重置时间，等新数据')
  expect(row('antigravity', 'week').textContent).toBe('本周未提供')
  expect(card('claude').textContent).toContain('2 运行')
  expect(card('codex').textContent).toContain('0 运行')
})

it('draws the remaining share and the time left in the window on one gauge', () => {
  const { card } = mount({ claude: { quotas: [quota(60, 300, 2 * HOUR)] } })
  const gauge = card('claude').querySelector('[data-window="fiveHour"]')!
  expect(gauge.querySelector('i')!.style.width).toBe('40%')
  expect(gauge.querySelector('b')!.style.left).toBe('40%')
  expect(gauge.querySelector('b')!.title).toBe('本窗口剩余时间')
})

it('Codex 的剩余点数紧跟本周窗口，快照断更时仍显示取整的点数', () => {
  const { card } = mount({ codex: { creditsRemaining: 12_345.75, quotas: [
    quota(20, 10080, DAY, now - HOUR), quota(50, 60, HOUR, now - HOUR),
  ] } })
  const codex = card('codex')
  const balance = codex.querySelector('[data-window="week"]')!.nextElementSibling!
  expect(balance.hasAttribute('data-credits')).toBe(true)
  expect([...balance.children].map(element => element.textContent)).toEqual(['附加点数', '12,346'])
  expect(balance.nextElementSibling?.getAttribute('data-window')).toBe('other:60')
  expect(codex.getAttribute('aria-label')).toContain('剩余附加点数 12,346（额外充值余额）')
  expect(codex.hasAttribute('data-stale')).toBe(true)
})

it('真实零点数显示为 0，缺失点数时整行消失', () => {
  const { card, view } = mount({ codex: { creditsRemaining: 0 } })
  expect(within(card('codex')).getByText('附加点数').nextElementSibling?.textContent).toBe('0')
  for (const agent of ['antigravity', 'claude'] as const) expect(within(card(agent)).queryByText('附加点数')).toBeNull()
  view.rerender(<UsageRail usage={{ codex: { state: 'ok' } }} t={t} now={now} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />)
  expect(within(card('codex')).queryByText('附加点数')).toBeNull()
  expect(within(card('codex')).queryByText('0')).toBeNull()
  expect(card('codex').getAttribute('aria-label')).not.toContain('剩余附加点数')
})

it.each([
  [100, 'ok'], [30, 'ok'], [29.75, 'warn'], [10, 'warn'], [9.75, 'danger'], [0, 'danger'],
] as const)('marks %s percent remaining as %s', (left, level) => {
  expect(quotaSlots({ quotas: [quota(100 - left, 300, HOUR)] }, now)[0]).toMatchObject({ state: 'live', left, level })
})

it('shows the tightest reading when a window has several, ignoring ones past their reset', () => {
  const slots = quotaSlots({ quotas: [quota(20, 300, HOUR), quota(60, 300, HOUR), quota(99, 300, -1), quota(5, 10080, DAY)] }, now)
  expect(slots.map(slot => slot.state === 'live' && slot.left)).toEqual([40, 95])
})

it('warns when a quota will run out before its reset and says roughly when', () => {
  // 60% used three hours into a five-hour window lasts two more hours of the remaining two: enough.
  // 90% used a day into the week runs out in under three hours.
  const { card } = mount({ widgetUpdatedAt: now, claude: { quotas: [quota(60, 300, 2 * HOUR), quota(90, 10080, 6 * DAY)] } })
  expect(card('claude').querySelector('[data-window="fiveHour"]')!.textContent).not.toContain('用完')
  expect(card('claude').querySelector('[data-window="week"]')!.textContent).toContain('▲ 预计今天 21:20 用完')
  expect(card('claude').getAttribute('aria-label')).toBe(
    'Claude Code，5 小时额度剩余 40%，2 小时后重置，本周额度剩余 10%，6 天后重置，预计今天 21:20 用完，0 个会话运行中')
})

it('names a later day in the warning and says so when nothing is left', () => {
  const { card } = mount({ widgetUpdatedAt: now, codex: { quotas: [quota(100, 300, HOUR), quota(40, 10080, 5 * DAY)] } })
  expect(card('codex').querySelector('[data-window="fiveHour"]')!.textContent).toContain('▲ 已用完')
  // 40% in two days: the other 60% lasts three more days, two short of the reset.
  const at = new Date(now + 3 * DAY)
  expect(card('codex').querySelector('[data-window="week"]')!.textContent).toContain(`▲ 预计 ${at.getMonth() + 1}/${at.getDate()} 18:40 用完`)
})

it('reads each card as a filter button with its quotas, warning and running count', () => {
  const onFilter = vi.fn()
  const usage: MonitorUsageSnapshot = { codex: { quotas: [quota(10, 10080, 6 * DAY)] } }
  const { view, card } = mount(usage, { onFilter, running: { codex: 1, claude: 0, antigravity: 0 } })
  expect(card('codex').getAttribute('aria-label')).toBe('Codex，5 小时额度未提供，本周额度剩余 90%，6 天后重置，1 个会话运行中')
  expect(card('codex').getAttribute('aria-pressed')).toBe('false')
  expect(card('codex').hasAttribute('aria-expanded')).toBe(false)
  fireEvent.click(card('codex'))
  expect(onFilter).toHaveBeenLastCalledWith('codex')
  view.rerender(<UsageRail usage={usage} t={t} now={now} agents={dispatchSources} running={idle} filter="codex" onFilter={onFilter} />)
  expect(card('codex').getAttribute('aria-pressed')).toBe('true')
  expect(card('claude').getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(card('codex'))
  expect(onFilter).toHaveBeenLastCalledWith('all')
  fireEvent.click(card('claude'))
  expect(onFilter).toHaveBeenLastCalledWith('claude')
})

it('charts thirty days ending today and says where a shorter record starts', () => {
  const daily = [6, 5, 3, 0].map((ago, index) => ({ dayKey: dayKey(now - ago * DAY), tokens: (index + 1) * 1_000_000, costUSD: index + 1 }))
  const history = dailyHistory(daily, now)
  expect(history.days).toHaveLength(30)
  expect(history.days.slice(0, 23).every(value => value === null)).toBe(true)
  expect(history.days.slice(23)).toEqual([1_000_000, 2_000_000, null, 3_000_000, null, null, 4_000_000])
  expect(history.since).toBe(dayKey(now - 6 * DAY))
  expect(history.today).toEqual(daily[3])
  const full = dailyHistory(Array.from({ length: 30 }, (_, index) => ({ dayKey: dayKey(now - (29 - index) * DAY), tokens: index })), now)
  expect(full.since).toBeUndefined()
  expect(dailyHistory([{ dayKey: dayKey(now - DAY), costUSD: 2.5 }], now).days.slice(-2)).toEqual([2.5, null])
  expect(dailyHistory(undefined, now)).toEqual({ days: Array(30).fill(null), unit: 'tokens', since: undefined, today: undefined })

  const first = new Date(now - 6 * DAY)
  const { card } = mount({
    codex: { tokens: 12_345_678_900, tokenScope: 'last30days', cost: { amount: 1234.25, currency: 'USD', kind: 'estimate', scope: 'last30days' },
      daily: Array.from({ length: 30 }, (_, index) => ({ dayKey: dayKey(now - (29 - index) * DAY), tokens: 12_345_678 })) },
    claude: { daily },
  })
  expect(card('claude').textContent).toContain(`${first.getMonth() + 1}/${first.getDate()} 起今日用量 400万`)
  expect([...card('claude').querySelectorAll('rect')].map(bar => bar.getAttribute('data-day')).slice(23))
    .toEqual(['past', 'past', 'none', 'past', 'none', 'none', 'today'])
  expect(card('codex').textContent).toContain('近 30 天今日用量 1234.5万')
  expect(card('codex').textContent).toContain('30 天用量 123.45亿 · 折算 $1,234')
  expect(card('codex').getAttribute('aria-label')).toBe(
    'Codex，5 小时额度未提供，本周额度未提供，今日用量 1234.5万（AI 读写内容的计量数，越大用得越多），30 天用量 123.45亿（AI 读写内容的计量数，越大用得越多），按公开单价折算 $1,234（不是实际账单），近 30 天有 30 天记录，单日最高用量 1234.5万（AI 读写内容的计量数，越大用得越多），0 个会话运行中')
  expect(card('antigravity').textContent).toContain('暂无每日记录今日用量 —')
  expect(card('antigravity').querySelectorAll('rect[data-day="none"]')).toHaveLength(30)
})

it('adds up today across enabled providers only, and shows the update time', () => {
  const today = dayKey(now)
  const sample: MonitorUsageSnapshot = {
    widgetUpdatedAt: now - 4 * MINUTE,
    codex: { daily: [{ dayKey: today, tokens: 12_345_678, costUSD: 25.25 }] },
    antigravity: { daily: [{ dayKey: dayKey(now - DAY), tokens: 9, costUSD: 9 }], todayTokens: 40_000_000, todayKey: today },
    claude: { daily: [{ dayKey: today, tokens: 300_000_000, costUSD: 100.5 }] },
  }
  const all = mount(sample)
  expect(all.panel.getByText('今日小计').nextElementSibling!.textContent).toBe('≥3.52亿 · $126')
  expect(all.view.container.querySelector('[data-usage-missing]')!.textContent).toBe('缺 Antigravity')
  expect(all.panel.getByText('18:40 更新')).toBeTruthy()
  expect(all.panel.getByText('18:40 · 4 分前')).toBeTruthy()
  expect(all.panel.getByText('来源：CodexBar').getAttribute('data-state')).toBe('on')
  expect(all.view.container.querySelector('[data-usage-stale]')).toBeNull()
  cleanup()
  // 关掉的助手不计入左栏今日合计。
  const one = mount(sample, { agents: ['codex'] })
  expect(one.panel.getByText('今日合计').nextElementSibling!.textContent).toBe('1234.5万 · $25.25')
  expect(one.view.container.querySelector('[data-usage-missing]')).toBeNull()
})

it('flags a snapshot older than thirty minutes and stops projecting from it', () => {
  const observedAt = now - 30 * MINUTE
  const usage: MonitorUsageSnapshot = { widgetUpdatedAt: observedAt, claude: { quotas: [quota(90, 10080, 6 * DAY, observedAt)] } }
  const { view, panel, card } = mount(usage)
  expect(view.container.querySelector('[data-usage-stale]')).toBeNull()
  expect(card('claude').textContent).toContain('用完')
  view.rerender(<UsageRail usage={usage} t={t} now={now + 1} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />)
  expect(view.container.querySelector('[data-usage-stale]')!.textContent).toBe('! 额度数据停在今天 18:14，已 30 分没更新。请确认 CodexBar 在运行。')
  expect(panel.getByText('数据已过期')).toBeTruthy()
  expect(panel.getByText('来源：CodexBar').getAttribute('data-state')).toBe('off')
  expect(card('claude').hasAttribute('data-stale')).toBe(true)
  expect(view.getByRole('img', { name: 'Claude Code 最低剩余 10%，数据已过期' }).hasAttribute('data-stale')).toBe(true)
  expect(card('claude').textContent).toContain('10%')
  expect(card('claude').textContent).not.toContain('用完')
  expect(card('claude').getAttribute('aria-label')).not.toContain('用完')
})

it('names the source that gave the newest reading and does not blame CodexBar for a stale local log', () => {
  const log = (observedAt: number) => ({ source: 'codex-log', observedAt, usedPercent: 40, windowMinutes: 10080, resetsAt: now + DAY }) as const
  // CodexBar stopped at ten, a local log read a quota four minutes ago: the time shown is the log's.
  const fresh = mount({ widgetUpdatedAt: now - 9 * HOUR, codex: { quotas: [log(now - 4 * MINUTE)] } })
  expect(fresh.panel.getByText('来源：本地记录')).toBeTruthy()
  expect(fresh.view.container.querySelector('[data-usage-stale]')).toBeNull()
  cleanup()
  // No CodexBar at all and an hour-old log: stale, without telling the reader to check CodexBar.
  const old = mount({ codex: { quotas: [log(now - HOUR)] } })
  expect(old.view.container.querySelector('[data-usage-stale]')!.textContent).not.toContain('CodexBar')
  cleanup()
  // Still waiting to read CodexBar: no verdict yet.
  const waiting = mount({ widgetState: 'pending', codex: { quotas: [log(now - HOUR)] } })
  expect(waiting.view.container.querySelector('[data-usage-stale]')).toBeNull()
  expect(waiting.panel.getByText(zh['monitor.codexBarPermission'])).toBeTruthy()
})

it('calls today a total only when every provider has both figures, and ignores a local count from another day', () => {
  const today = dayKey(now)
  const row = { dayKey: today, tokens: 1_000_000, costUSD: 2 }
  const { view, panel } = mount({ codex: { daily: [row] }, antigravity: { daily: [row] }, claude: { daily: [row] } })
  expect(panel.getByText('今日合计').nextElementSibling!.textContent).toBe('300万 · $6.00')
  expect(view.container.querySelector('[data-usage-missing]')).toBeNull()
  cleanup()
  const late = mount({ codex: { daily: [row] }, antigravity: { daily: [row] }, claude: { todayTokens: 5, todayKey: dayKey(now - DAY) } })
  expect(late.panel.getByText('今日小计').nextElementSibling!.textContent).toBe('200万 · $4.00')
  expect(late.view.container.querySelector('[data-usage-missing]')!.textContent).toBe('缺 Claude Code')
  expect(late.card('claude').textContent).toContain('今日用量 —')
  expect(usageToday({ todayTokens: 5, todayKey: today, daily: [{ dayKey: today, costUSD: 3 }] }, now)).toEqual({ tokens: 5, partial: true, costUSD: 3 })
  expect(usageToday({ todayTokens: 5, todayKey: today, daily: [row] }, now)).toEqual({ tokens: 1_000_000, partial: false, costUSD: 2 })
  // 派活那份没读到时，今日数也标明只是下限。
  expect(usageToday({ incomplete: true, daily: [row] }, now)).toEqual({ tokens: 1_000_000, partial: false, incomplete: true, costUSD: 2 })
  cleanup()
  const short = mount({ codex: { daily: [row], tokens: 5_000_000, tokenScope: 'last30days', cost: { amount: 9, currency: 'USD', kind: 'estimate', scope: 'last30days' }, incomplete: true }, antigravity: { daily: [row] }, claude: { daily: [row] } })
  expect(short.card('codex').textContent).toContain('≥100万')
  expect(short.card('codex').textContent).toContain('≥500万')
  expect(short.card('codex').textContent).toContain('≥$9.00')
  expect(short.card('codex').outerHTML).not.toContain('用量来自本地记录')
  expect(short.panel.getByText('今日合计').nextElementSibling!.textContent).toBe('≥300万 · ≥$6.00')
  // 「至少这么多」不能因为取整变得更大。
  cleanup()
  const floor = mount({ codex: { daily: [{ ...row, costUSD: 100.66 }], incomplete: true }, antigravity: {}, claude: {} })
  expect(floor.panel.getByText('今日小计').nextElementSibling!.textContent).toBe('≥100万 · ≥$100')
  cleanup()
  // Cents stay visible, so a small day never reads as zero.
  const cents = { dayKey: today, tokens: 1_000, costUSD: 0.44 }
  const small = mount({ codex: { daily: [cents] }, antigravity: { daily: [cents] }, claude: { daily: [cents] } })
  expect(small.panel.getByText('今日合计').nextElementSibling!.textContent).toBe('3000 · $1.32')
})

it('keeps a local lower bound marked on the card and beside the thirty-day total it sits with', () => {
  const { card } = mount({ claude: { tokens: 9_000_000, tokenScope: 'last30days', todayTokens: 1_250_000, todayKey: dayKey(now) } })
  expect(card('claude').textContent).toContain('今日用量 ≥125万')
  expect(card('claude').textContent).toContain('30 天用量 900万')
  expect(card('claude').getAttribute('aria-label')).toContain('今日用量 ≥125万（AI 读写内容的计量数，越大用得越多），30 天用量 900万（AI 读写内容的计量数，越大用得越多）')
})

it('charts cost when no day has tokens, shows a cost-only today, and tells a zero day from a missing one', () => {
  const { card } = mount({
    codex: { daily: [{ dayKey: dayKey(now - 2 * DAY), costUSD: 0 }, { dayKey: dayKey(now), costUSD: 2.4 }] },
    claude: { daily: [{ dayKey: dayKey(now - 2 * DAY), tokens: 0 }, { dayKey: dayKey(now - DAY), costUSD: 9 }, { dayKey: dayKey(now), tokens: 500 }] },
  })
  const tail = (agent: MonitorAgent) => [...card(agent).querySelectorAll('rect')].slice(-3).map(bar => bar.getAttribute('data-day'))
  const first = new Date(now - 2 * DAY); const since = `${first.getMonth() + 1}/${first.getDate()}`
  expect(tail('codex')).toEqual(['zero', 'none', 'today'])
  expect(card('codex').textContent).toContain(`${since} 起 · 按费用今日 $2`)
  expect(card('codex').getAttribute('aria-label')).toContain('今日按公开单价折算 $2.40（不是实际账单），近 30 天有 2 天记录，单日最高按公开单价折算 $2.40（不是实际账单），')
  // Tokens win as soon as one day has them; a day with only a cost is then missing from the chart.
  expect(tail('claude')).toEqual(['zero', 'none', 'today'])
  expect(card('claude').textContent).toContain(`${since} 起今日用量 500`)
  expect(card('claude').getAttribute('aria-label')).toContain('单日最高用量 500')
  // Small costs scale to their own peak, and a token day that slid out of the thirty days does not pick the unit.
  const history = dailyHistory([{ dayKey: dayKey(now - 30 * DAY), tokens: 7 }, { dayKey: dayKey(now - DAY), costUSD: 0.02 }, { dayKey: dayKey(now), costUSD: 0.04 }], now)
  expect(history.unit).toBe('cost')
  expect(history.days.slice(-2)).toEqual([0.02, 0.04])
  cleanup()
  const small = mount({ codex: { daily: [{ dayKey: dayKey(now - DAY), costUSD: 0.02 }, { dayKey: dayKey(now), costUSD: 0.04 }] } })
  expect([...small.card('codex').querySelectorAll('rect')].slice(-2).map(bar => Number(bar.getAttribute('height')))).toEqual([7, 14])
})

it('shows a quota of another or unstated window as its own row and counts it in the compact rail', () => {
  const { view, card } = mount({ widgetUpdatedAt: now, codex: { quotas: [
    quota(20, 10080, DAY), quota(70, 1440, 6 * HOUR), quota(40, 90, HOUR),
    { source: 'codexbar', observedAt: now, usedPercent: 93 },
  ] } })
  expect([...card('codex').querySelectorAll('[data-window]')].map(row => row.getAttribute('data-window')))
    .toEqual(['fiveHour', 'week', 'other:90', 'other:1440', 'other:unknown'])
  expect(card('codex').querySelector('[data-window="other:1440"]')!.textContent).toContain('1 天剩 30%6 小时后重置')
  expect(card('codex').querySelector('[data-window="other:90"]')!.textContent).toContain('90 分钟剩 60%')
  expect(card('codex').querySelector('[data-window="other:unknown"]')!.textContent).toBe('额度剩 7%')
  expect(card('codex').getAttribute('aria-label')).toContain('1 天额度剩余 30%')
  expect(card('codex').getAttribute('aria-label')).toContain('，额度剩余 7%，')
  expect(view.getByRole('img', { name: 'Codex 最低剩余 7%' }).getAttribute('data-level')).toBe('danger')
  expect(card('claude').querySelectorAll('[data-window]')).toHaveLength(2)
})

it('dims and labels only the provider whose reading is old, and stops projecting from it', () => {
  const old = now - 40 * MINUTE
  const { view, panel, card } = mount({ widgetUpdatedAt: now - MINUTE,
    codex: { quotas: [quota(90, 10080, 6 * DAY, old)] }, claude: { quotas: [quota(90, 10080, 6 * DAY)] } })
  expect(view.container.querySelector('[data-usage-stale]')).toBeNull()
  expect(panel.getByText('来源：CodexBar').getAttribute('data-state')).toBe('on')
  expect(card('codex').hasAttribute('data-stale')).toBe(true)
  expect(card('codex').textContent).toContain('数据停在今天 18:04')
  expect(card('codex').textContent).not.toContain('用完')
  expect(card('codex').getAttribute('aria-label')).toContain('数据停在今天 18:04')
  expect(card('claude').hasAttribute('data-stale')).toBe(false)
  expect(card('claude').textContent).toContain('用完')
  expect(view.getAllByRole('img').map(mini => mini.hasAttribute('data-stale'))).toEqual([true, false, false])
})

it('counts a fresh quota from a provider’s own log as data when CodexBar gave none', () => {
  const { view, panel, card } = mount({ codex: { quotas: [{ source: 'codex-log', observedAt: now - 2 * MINUTE, usedPercent: 25, windowMinutes: 10080 }] } })
  expect(panel.queryByText('暂无额度数据')).toBeNull()
  expect(panel.getByText('18:42 更新')).toBeTruthy()
  expect(panel.getByText('来源：本地记录').getAttribute('data-state')).toBe('on')
  expect(card('codex').hasAttribute('data-stale')).toBe(false)
  expect(view.container.querySelector('[data-usage-stale]')).toBeNull()
})

it('says a quota may already be used up when its pace ran out after the reading', () => {
  const { card } = mount({ widgetUpdatedAt: now, claude: { quotas: [quota(99, 300, 2 * HOUR, now - 20 * MINUTE)] } })
  expect(card('claude').querySelector('[data-window="fiveHour"]')!.textContent).toContain('▲ 可能已用完，等新数据')
  expect(card('claude').getAttribute('aria-label')).toContain('可能已用完，等新数据')
})

it('says the snapshot is still being read, was not found, or failed', () => {
  const { view, panel, card } = mount(undefined)
  expect(panel.getAllByText('正在读取额度')).toHaveLength(2)
  // 还没读到就写“未提供”“缺 Codex”，会让人以为真的没有。
  expect(card('codex').querySelector('[data-window="fiveHour"]')!.textContent).toBe('5 小时读取中')
  expect(view.container.textContent).not.toMatch(/未提供|暂无每日记录/u)
  expect(view.container.querySelector('[data-usage-missing]')).toBeNull()
  view.rerender(<UsageRail usage={{ codex: { state: 'error' } }} t={t} now={now} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />)
  expect(panel.getAllByText('暂无额度数据')).toHaveLength(2)
  expect(card('codex').querySelector('[data-window="fiveHour"]')!.textContent).toBe('5 小时未提供')
  expect(within(card('codex')).getByText('读取失败')).toBeTruthy()
  expect(card('codex').getAttribute('aria-label')).toContain('读取失败')
  expect(panel.getByText('今日合计').nextElementSibling!.textContent).toBe('—')
})

it('summarises each provider’s tightest share for the compact rail', () => {
  const { view } = mount({
    codex: { quotas: [quota(51, 10080, DAY)] },
    claude: { quotas: [quota(57, 300, HOUR), quota(96, 10080, DAY)] },
  })
  const minis = view.getAllByRole('img')
  expect(minis.map(mini => [mini.getAttribute('aria-label'), mini.getAttribute('data-level'), mini.textContent])).toEqual([
    ['Codex 最低剩余 49%', 'ok', 'Co49%'], ['Antigravity 暂无额度', null, 'An—'], ['Claude Code 最低剩余 4%', 'danger', 'Cl4%'],
  ])
})

it('opens the compact usage panel and restores keyboard focus on Escape', () => {
  const { view, card } = mount(undefined)
  const toggle = view.getByRole('button', { name: '用量一览' })
  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  card('codex').focus()
  fireEvent.click(card('codex'))
  expect(toggle.getAttribute('aria-expanded')).toBe('true')
  fireEvent.keyDown(card('codex'), { key: 'Escape' })
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  expect(document.activeElement).toBe(toggle)
  fireEvent.click(toggle)
  fireEvent.mouseDown(document.body)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(toggle)
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true)
  fireEvent(document, new Event('visibilitychange'))
  hidden.mockReturnValue(false)
  expect(toggle.getAttribute('aria-expanded')).toBe('false')
})

it.each(['zh-yue', 'en-a', 'zz-ZZ'])('renders tokens and currency in a supported locale for %s', (language) => {
  const { card } = mount({ codex: {
    tokens: 22_888_888_888, partial: true, tokenScope: 'last30days',
    cost: { currency: 'USD', amount: 1234, kind: 'estimate', scope: 'last30days' },
  } }, {}, language)
  const locale = language === 'zh-yue' ? Intl.NumberFormat.supportedLocalesOf('yue')[0] : undefined
  const count = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 2, roundingMode: 'floor' }).format(22_888_888_888)
  const price = new Intl.NumberFormat(locale, { style: 'currency', currency: 'USD', currencyDisplay: 'narrowSymbol', maximumFractionDigits: 0 }).format(1234)
  expect(card('codex').textContent).toContain(`30 天用量 ≥${count} · 折算 ${price}`)
})

it('prefers a thirty-day widget total to the same source log without adding them', async () => {
  const { startMonitor }=await import('../../src/renderer/workbench/start-monitor.ts')
  const { waitFor }=await import('@testing-library/react')
  const now=Date.now(); const text=JSON.stringify({ timestamp:new Date(now).toISOString(),type:'event_msg',payload:{ type:'token_count',info:{ total_token_usage:{ total_tokens:99 } } } })+'\n'
  const daily=[{ dayKey:'2026-12-04',tokens:7,costUSD:1 }]
  const bridge={ files:async()=>[{ path:'/synthetic',product:'codex' as const }],read:async(_path:string,offset:number)=>({ text:text.slice(offset),bytes:text.length-offset,size:text.length }),readText:async()=>null,subscribe:()=>()=>{},usage:async()=>({ codex:{ tokens:500,tokenScope:'last30days' as const,tokenObservedAt:now,daily,cost:{ amount:2,currency:'USD',kind:'estimate' as const,scope:'last30days' as const } } }) }
  vi.stubGlobal('dshDesktop',{ generationMonitor:bridge })
  let latest:import('../../src/renderer/workbench/monitor/model.ts').MonitorSnapshot|undefined
  const stop=startMonitor((value)=>{latest=value})
  try {
    await waitFor(()=>expect(latest?.usage?.codex?.tokens).toBe(500));expect(latest?.usage?.codex?.cost?.scope).toBe('last30days')
    // The daily series only comes from the host, so merging the session log must keep it.
    expect(latest?.usage?.codex?.daily).toEqual(daily)
  } finally {stop();vi.unstubAllGlobals()}
})

it('keeps both model families and a missing window from the CodexBar widget', () => {
  const fixture = JSON.parse(readFileSync('tests/fixtures/antigravity-widget.json', 'utf8'))
  fixture.generatedAt = new Date(now).toISOString()
  const { card } = mount(parseWidgetSnapshot(fixture, now))
  const ag = card('antigravity')
  expect([...ag.querySelectorAll('strong')].map(el => el.textContent)).toEqual(['Gemini', 'Claude/GPT'])
  for (const [key, expected] of [['Gemini:fiveHour', '98%'], ['Gemini:week', '99.6%'],
    ['Claude/GPT:fiveHour', '未提供'], ['Claude/GPT:week', '0%']]) {
    const row = ag.querySelector('[data-window="' + key + '"]')!
    expect(row.textContent).toContain(expected)
    if (expected !== '未提供') expect(row.textContent).toContain('重置')
  }
  expect(ag.querySelector('[data-window="Claude/GPT:week"]')?.textContent).toContain('已用完')
})

it('retains valid unclassified quota rows in a mixed snapshot, and suppresses stale exhaustion warnings', () => {
  const fixture = JSON.parse(readFileSync('tests/fixtures/antigravity-widget.json', 'utf8'))
  fixture.generatedAt = new Date(now - 31 * MINUTE).toISOString()
  fixture.entries[0].usageRows.push({ title: 'Other model', window: { usedPercent: 75, windowMinutes: 300 } },
    { title: 'Other weekly', window: { usedPercent: 10, windowMinutes: 10080 } })
  const { card } = mount(parseWidgetSnapshot(fixture, now))
  const ag = card('antigravity')
  expect(ag.querySelector('[data-window="ungrouped:0"]')?.textContent).toContain('Other model5 小时剩 25%')
  expect(ag.querySelector('[data-window="ungrouped:1"]')?.textContent).toContain('Other weekly本周剩 90%')
  expect(ag.querySelector('[data-window="Claude/GPT:week"]')?.textContent).toContain('0%')
  expect(ag.textContent).not.toContain('已用完')
})

it('按左栏同一格的预测和红色等级上报，两类预警可以先后成立', () => {
  const reportUsageAlerts = vi.fn(async () => true)
  const resetsAt = now + 2 * HOUR
  const reading = (used: number) => ({ codex: { quotas: [quota(used, 300, 2 * HOUR)] } })
  const { view } = mount(reading(80), { reportUsageAlerts })
  const cell = { observedAt: now, agent: 'codex', window: '5h', resetsAt }
  expect(reportUsageAlerts).toHaveBeenLastCalledWith([{ ...cell, kind: 'short', left: 20, runsOutAt: now + 45 * MINUTE }])
  view.rerender(<UsageRail usage={reading(90.25)} t={t} now={now} agents={dispatchSources} running={idle} filter="all"
    onFilter={() => {}} reportUsageAlerts={reportUsageAlerts} />)
  expect(reportUsageAlerts).toHaveBeenLastCalledWith([
    { ...cell, kind: 'short', left: 9, runsOutAt: expect.any(Number) }, { ...cell, kind: 'low', exhausted: false, left: 9 },
  ])
})

it('过期和关闭的来源静默，预测未知仍报低额，Antigravity 两组独立', () => {
  const reportUsageAlerts = vi.fn(async () => true)
  mount({
    codex: { quotas: [quota(95, 300, 2 * HOUR)] },
    claude: { quotas: [quota(95, 300, 2 * HOUR, now - 31 * MINUTE), quota(98, 10080, 8 * DAY)] },
    antigravity: { groupedQuotas: true, quotas: [
      { ...quota(100, 300, HOUR), group: 'Gemini' }, { ...quota(100, 10080, DAY), group: 'Claude/GPT' },
    ] },
  }, { agents: ['claude', 'antigravity'], reportUsageAlerts })
  expect(reportUsageAlerts).toHaveBeenCalledWith([
    { observedAt: now, agent: 'antigravity', group: 'Gemini', window: '5h', kind: 'low', exhausted: true, left: 0, resetsAt: now + HOUR },
    { observedAt: now, agent: 'antigravity', group: 'Claude/GPT', window: 'week', kind: 'low', exhausted: true, left: 0, resetsAt: now + DAY },
    { observedAt: now, agent: 'claude', window: 'week', kind: 'low', exhausted: false, left: 2, resetsAt: now + 8 * DAY },
  ])
})

it('等待读取时不建立新鲜基线，断更条目与顶部红色提示同时出现', () => {
  const reportUsageAlerts = vi.fn(async () => true)
  const { view } = mount(undefined, { reportUsageAlerts })
  const update = (usage: MonitorUsageSnapshot, time: number) => view.rerender(<UsageRail usage={usage} t={t} now={time}
    agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} reportUsageAlerts={reportUsageAlerts} />)
  update({}, now)
  update({ widgetState: 'pending', codex: { quotas: [quota(99, 300, HOUR)] } }, now)
  expect(reportUsageAlerts).toHaveBeenLastCalledWith('withdraw-stale')
  const empty = (at: number) => parseWidgetSnapshot({ generatedAt: new Date(at).toISOString(), entries: [] }, at)
  update(empty(now), now + 30 * MINUTE)
  expect(reportUsageAlerts).toHaveBeenLastCalledWith('withdraw-stale')
  update(empty(now), now + 30 * MINUTE + 1)
  expect(reportUsageAlerts).toHaveBeenLastCalledWith('withdraw-stale')
  const observedAt = now + 31 * MINUTE
  update({ widgetUpdatedAt: observedAt, codex: { quotas: [quota(10, 300, 2 * HOUR, observedAt)] } }, observedAt)
  expect(reportUsageAlerts).toHaveBeenLastCalledWith([])
  const later = observedAt + 30 * MINUTE + 1
  update(empty(later), later)
  expect(view.container.querySelector('[data-usage-stale]')).toBeTruthy()
  expect(reportUsageAlerts).toHaveBeenLastCalledWith([{ kind: 'stale', staleSince: observedAt }])
  update({ widgetState: 'pending' }, later)
  expect(reportUsageAlerts).toHaveBeenLastCalledWith('withdraw-stale')
})

it('左栏从 CodexBar 断更切到新目录的日志断更时撤回旧上报', () => {
  const at = now - 40 * MINUTE
  const report = vi.fn(async () => true)
  const { view } = mount({ widgetQuotaAt: at }, { reportUsageAlerts: report })
  expect(report).toHaveBeenLastCalledWith([{ kind: 'stale', staleSince: at }])
  view.rerender(<UsageRail usage={{ widgetQuotaAt: at, lastLogQuotaAt: at + MINUTE }} t={t} now={now}
    agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} reportUsageAlerts={report} />)
  expect(view.container.querySelector('[data-usage-stale]')?.textContent).toContain('本地日志')
  expect(report).toHaveBeenLastCalledWith('withdraw-stale')
})

it('已有快照后刷新耗时，新鲜额度仍可提醒，断更等待左栏出现红色提示', () => {
  const reportUsageAlerts = vi.fn(async () => true)
  const { view } = mount({ widgetUpdatedAt: now }, { reportUsageAlerts })
  const refresh = (time: number) => view.rerender(<UsageRail
    usage={{ widgetState: 'pending', widgetUpdatedAt: now, codex: { quotas: [quota(100, 300, HOUR)] } }}
    now={time} t={t} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} reportUsageAlerts={reportUsageAlerts} />)
  refresh(now)
  expect(reportUsageAlerts).toHaveBeenLastCalledWith([{ observedAt: now, agent: 'codex', window: '5h', kind: 'low', exhausted: true, left: 0, resetsAt: now + HOUR }])
  reportUsageAlerts.mockClear()
  refresh(now + 31 * MINUTE)
  expect(view.container.querySelector('[data-usage-stale]')).toBeNull()
  expect(reportUsageAlerts).toHaveBeenLastCalledWith('withdraw-stale')
})

it('新鲜低额读数缺少重置时间时只报低额，剩余不足 1% 仍标记为未用完', () => {
  const reportUsageAlerts = vi.fn(async () => true)
  mount({ antigravity: { groupedQuotas: true, quotas: [
    { source: 'codexbar', group: 'Gemini', windowMinutes: 10080, observedAt: now - MINUTE, usedPercent: 99.25 },
  ] } }, { reportUsageAlerts })
  expect(reportUsageAlerts).toHaveBeenCalledWith([
    { observedAt: now - MINUTE, agent: 'antigravity', group: 'Gemini', window: 'week', kind: 'low', exhausted: false, left: 0 },
  ])
})

it.each([
  ['只有本地日志', undefined, undefined, false],
  ['本地日志较新', -1, -1, false],
  ['CodexBar 额度较新', -1, 1, true],
  ['空快照与日志同时更新', 0, undefined, false],
] as const)('断更预警跟随左栏提示的来源：%s', (_, widgetAge, quotaAge, expected) => {
  const reportUsageAlerts = vi.fn(async () => true)
  const at = now - 35 * MINUTE
  const { view } = mount({ widgetUpdatedAt: now }, { reportUsageAlerts })
  reportUsageAlerts.mockClear()
  const usage: MonitorUsageSnapshot = {
    ...(widgetAge !== undefined && { widgetUpdatedAt: at + widgetAge }),
    codex: { quotas: [{ ...quota(95, 300, HOUR, at), source: 'codex-log' }] },
    ...(quotaAge !== undefined && { claude: { quotas: [quota(95, 300, HOUR, at + quotaAge)] } }),
  }
  view.rerender(<UsageRail usage={usage} t={t} now={now} agents={dispatchSources} running={idle} filter="all"
    onFilter={() => {}} reportUsageAlerts={reportUsageAlerts} />)
  const banner = view.container.querySelector('[data-usage-stale]')!.textContent!
  expect(banner.includes('请确认 CodexBar 在运行')).toBe(expected)
  if (expected) expect(reportUsageAlerts).toHaveBeenCalledWith([{ kind: 'stale', staleSince: at + Math.max(0, quotaAge ?? 0) }])
  else expect(reportUsageAlerts).toHaveBeenLastCalledWith('withdraw-stale')
})

it('混合 Antigravity 快照的未分组窗口按空组上报，同窗口两类预警都取剩余最少的读数', () => {
  const reportUsageAlerts = vi.fn(async () => true)
  const { card } = mount({ antigravity: { groupedQuotas: true, quotas: [
    { ...quota(100, 300, HOUR), group: 'Gemini' },
    ...Array.from({ length: 21 }, (_, i) => ({ ...quota(i === 20 ? 100 : 91 + i / 3, 300, HOUR), label: '其他模型 ' + i })),
    { ...quota(99.25, 10080, 8 * DAY), label: '周读数' },
  ] } }, { reportUsageAlerts })
  expect(card('antigravity').querySelector('[data-window="ungrouped:0"]')?.getAttribute('data-level')).toBe('danger')
  expect(reportUsageAlerts).toHaveBeenLastCalledWith([
    { observedAt: now, agent: 'antigravity', group: 'Gemini', window: '5h', kind: 'low', exhausted: true, left: 0, resetsAt: now + HOUR },
    { observedAt: now, agent: 'antigravity', label: '其他模型 20', window: '5h', kind: 'low', exhausted: true, left: 0, resetsAt: now + HOUR },
    { observedAt: now, agent: 'antigravity', label: '周读数', window: 'week', kind: 'low', exhausted: false, left: 0, resetsAt: now + 8 * DAY },
  ])
})

it.each([false, true])('撤销额外目录后断更提醒恢复到仍受监控的最近额度来源，快照已清空 %s', async empty => {
  const { startMonitor } = await import('../../src/renderer/workbench/start-monitor.ts')
  vi.useFakeTimers()
  vi.setSystemTime(now)
  const logAt = now - 40 * MINUTE, widgetAt = now - HOUR
  let removed = false
  let hideWidget = false
  let revoke: (homes: string[]) => void = () => {}
  const body = JSON.stringify({ type: 'event_msg', timestamp: logAt, payload: { type: 'token_count',
    rate_limits: { primary: { window_minutes: 300, used_percent: 50 } } } }) + '\n'
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => removed ? [] : [{ path: '/extra/sessions/one', product: 'codex', identity: 'one', stamp: '1', size: body.length }],
    read: async () => ({ data: Buffer.from(body), version: '1', size: body.length, bytes: body.length }),
    usage: async () => hideWidget ? {} : { codex: { quotas: [quota(30, 300, HOUR, widgetAt)] } },
    subscribe(listener: typeof revoke) { revoke = listener; return () => {} },
  } })
  const report = vi.fn(async () => true)
  const { view } = mount(undefined)
  const stop = startMonitor(s => view.rerender(<UsageRail usage={s.usage} now={now} t={t} agents={dispatchSources}
    running={idle} filter="all" onFilter={() => {}} reportUsageAlerts={report} />))
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(view.container.querySelector('[data-usage-stale]')?.textContent).toContain('本地')
    if (empty) {
      hideWidget = true
      await vi.advanceTimersByTimeAsync(30_000)
    }
    removed = true
    revoke(['/extra'])
    await vi.advanceTimersByTimeAsync(0)
    expect(view.container.querySelector('[data-usage-stale]')?.textContent).toContain('CodexBar')
    expect(report).toHaveBeenLastCalledWith([{ kind: 'stale', staleSince: widgetAt }])
  } finally { stop(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it.each([30 * MINUTE, 30 * MINUTE + 1])('新日志和其他助手的新快照不覆盖余额采样时间，余额已采样 %s 毫秒', age => {
  const snapshot = parseWidgetSnapshot({ generatedAt: new Date(now).toISOString(), entries: [
    { provider: 'codex', updatedAt: new Date(now - age).toISOString(), creditsRemaining: 0 },
    { provider: 'claude', updatedAt: new Date(now).toISOString() },
  ] }, now)
  const { card } = mount({ ...snapshot, codex: { ...snapshot.codex, observedAt: now,
    quotas: [{ ...quota(10, 300, HOUR), source: 'codex-log' }] } })
  const codex = card('codex')
  const balance = codex.querySelector('[data-window="week"]')!.nextElementSibling!
  expect(balance.textContent).toContain('附加点数0')
  expect(balance.textContent!.includes('数据停在')).toBe(age > 30 * MINUTE)
  expect(codex.getAttribute('aria-label')!.includes('剩余附加点数 0（额外充值余额），数据停在')).toBe(age > 30 * MINUTE)
  expect(codex.hasAttribute('data-stale')).toBe(false)
})

it('没装 CodexBar 时可打开下载页，有本地用量时保留读数和一行安装提示', () => {
  const open = vi.fn()
  const rail = (usage: MonitorUsageSnapshot) => <MarkdownDelegateProvider openExternalLink={open}>
    <UsageRail usage={usage} t={t} now={now} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />
  </MarkdownDelegateProvider>
  const view = render(rail({ widgetState: 'not-installed' }))
  expect(view.getByText('没装 CodexBar')).toBeTruthy()
  expect(view.getByText(zh['monitor.codexBarHelp'])).toBeTruthy()
  expect(view.queryByText(zh['monitor.codexBarPermission'])).toBeNull()
  fireEvent.click(view.getByRole('link', { name: '去下载 CodexBar' }))
  expect(open).toHaveBeenCalledExactlyOnceWith('https://github.com/steipete/CodexBar')
  view.rerender(rail({ widgetState: 'not-installed', claude: { tokens: 73 } }))
  expect(view.container.textContent).toContain('全期用量 73')
  expect(view.getByRole('link', { name: '装上 CodexBar 可看剩余额度' })).toBeTruthy()
  expect(view.queryByText(zh['monitor.usageError'])).toBeNull()
  view.rerender(rail({ claude: { quotas: [quota(50, 300, HOUR, now - HOUR)] } }))
  expect(view.getByText(zh['monitor.usageStaleHead'])).toBeTruthy()
  expect(view.queryByRole('link')).toBeNull()
})

it('已有 CodexBar 更新时间时刷新仍显示正在读取额度和上次时间', () => {
  const { panel } = mount({ widgetState: 'pending', widgetUpdatedAt: now - 4 * MINUTE })
  expect(panel.getByText('正在读取额度')).toBeTruthy()
  expect(panel.getByText(/^18:40 · /u)).toBeTruthy()
  expect(panel.queryByText(zh['monitor.codexBarPermission'])).toBeNull()
})

it('未启用助手的本地用量和读取错误不影响安装提示', () => {
  const { view } = mount({ widgetState: 'not-installed', claude: { tokens: 73, state: 'error' } }, { agents: ['codex'] })
  expect(view.getByText('没装 CodexBar')).toBeTruthy()
  expect(view.container.textContent).not.toContain('全期用量 73')
  expect(view.queryByText('读取失败')).toBeNull()
  expect(view.queryByText(zh['monitor.codexBarLocal'])).toBeNull()
})

it('没有本地用量时仍显示已启用助手的读取失败', () => {
  const { card } = mount({ widgetState: 'not-installed', codex: { state: 'error' } }, { agents: ['codex'] })
  expect(within(card('codex')).getByText('读取失败')).toBeTruthy()
})

const apiCredit = (provider: ApiCredit['provider'], state: ApiCredit['state'], rest: Partial<ApiCredit> = {}): ApiCredit =>
  ({ provider, state, spentUSD: 0, oursUSD: 0, hermesUSD: 0, calls: 0, updatedAt: now, ...rest })
const apiCard = (view: ReturnType<typeof mount>['view'], provider: ApiCredit['provider']) =>
  view.container.querySelector<HTMLElement>(`[data-provider="${provider}"]`)!

it('API 赠送额度每家一张卡，排在订阅卡之后，写清剩余、过期日和状态', () => {
  const { view } = mount({ apiCredits: [
    apiCredit('google', 'stopped', { grantUSD: 20, leftUSD: 1, spentUSD: 19, oursUSD: 19, expires: '2026-12-31' }),
    apiCredit('openai', 'ok', { grantUSD: 50, leftUSD: 12.75, spentUSD: 37.25, oursUSD: 34.25, hermesUSD: 3, expires: '2026-12-31' }),
    apiCredit('anthropic', 'low', { grantUSD: 25, leftUSD: 2.5, spentUSD: 22.5, oursUSD: 22.5, expires: '2027-01-05' }),
  ] })
  const group = view.getByRole('group', { name: 'API 赠送额度' })
  const cards = [...group.querySelectorAll('[data-provider]')]
  expect(cards.map(card => card.firstElementChild!.firstElementChild!.textContent)).toEqual(['OpenAI', 'Anthropic', 'Gemini'])
  const last = [...view.container.querySelectorAll('button[data-agent]')].at(-1)!
  expect(last.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  expect(group.querySelector('button')).toBeNull()

  const openai = apiCard(view, 'openai')
  expect(openai.textContent).toBe('OpenAI12-31 过期剩余$12.75 / $50已用 $37.25 · Hermes $3')
  expect(openai.querySelector('i')!.style.width).toBe('25.5%')
  const anthropic = apiCard(view, 'anthropic')
  expect(anthropic.textContent).toBe('Anthropic01-05 过期剩余$2.50 / $25▲ 余额偏低已用 $22.50')
  expect(anthropic.querySelector('[data-level]')!.getAttribute('data-level')).toBe('warn')
  const gemini = apiCard(view, 'google')
  expect(gemini.textContent).toContain('已到停用线，不再调用')
  expect(gemini.querySelector('[data-level]')!.getAttribute('data-level')).toBe('danger')
})

it('API 额度用尽和过期各有说法，还没设的不显示金额和进度条', () => {
  const { view } = mount({ apiCredits: [
    apiCredit('openai', 'exhausted', { grantUSD: 50, leftUSD: 0, spentUSD: 50, oursUSD: 50, expires: '2026-12-31' }),
    apiCredit('anthropic', 'expired', { grantUSD: 25, leftUSD: 4, spentUSD: 21, oursUSD: 21, expires: '2026-11-30' }),
    apiCredit('google', 'unset', { spentUSD: 1.2, oursUSD: 1.2, expires: '2026-12-31' }),
  ] })
  expect(apiCard(view, 'openai').textContent).toBe('OpenAI12-31 过期剩余$0 / $50▲ 已用尽已用 $50')
  expect(apiCard(view, 'openai').querySelector('i')!.style.width).toBe('0%')
  expect(apiCard(view, 'anthropic').textContent).toBe('Anthropic剩余$4 / $25▲ 已过期已用 $21')
  const unset = apiCard(view, 'google')
  expect(unset.textContent).toBe('Gemini还没设赠送额度')
  expect(unset.textContent).not.toContain('$')
  expect(unset.querySelector('i')).toBeNull()
})

it('没有 API 额度数据时整组不出现，没装 CodexBar 也照样显示已有的 API 额度', () => {
  for (const apiCredits of [undefined, []]) {
    const { view } = mount({ ...(apiCredits && { apiCredits }) })
    expect(view.queryByRole('group', { name: 'API 赠送额度' })).toBeNull()
    expect(view.container.querySelector('[data-provider]')).toBeNull()
    cleanup()
  }
  const { view } = mount({ widgetState: 'not-installed', apiCredits: [apiCredit('openai', 'ok', { grantUSD: 50, leftUSD: 50 })] })
  expect(view.container.querySelector('button[data-agent]')).toBeNull()
  expect(apiCard(view, 'openai').textContent).toBe('OpenAI剩余$50 / $50已用 $0')
  view.unmount()
  const tiny = mount({ apiCredits: [apiCredit('openai', 'ok', { grantUSD: 50, leftUSD: 49.9994, spentUSD: 0.0006, oursUSD: 0.0006 })] })
  expect(apiCard(tiny.view, 'openai').textContent).toBe('OpenAI剩余$50 / $50已用 <$0.01')
  tiny.view.unmount()
  // 余额缺失时不能把赠送总额当成剩余；透支不足一分写 $0。
  const odd = mount({ apiCredits: [apiCredit('openai', 'exhausted', { grantUSD: 100, spentUSD: 100, oursUSD: 100 }), apiCredit('anthropic', 'stopped', { grantUSD: 10, leftUSD: -0.003 })] })
  expect(apiCard(odd.view, 'openai').textContent).not.toContain('$100 /')
  expect(apiCard(odd.view, 'openai').textContent).not.toMatch(/剩余\$100/u)
  expect(apiCard(odd.view, 'anthropic').textContent).toContain('剩余$0 / $10')
})

it('窗口不在前面时，还没数完的用量数完就换上，之后停在这一次', () => {
  document.documentElement.dataset.foreground = 'false'
  vi.useFakeTimers({ now })
  try {
    const of = (tokens: number, more: object = {}): MonitorUsageSnapshot => ({ codex: { tokens, tokenScope: 'last30days', tokenObservedAt: now, ...more } })
    let usage: MonitorUsageSnapshot = { ...of(10_000, { incomplete: true }), counting: true }
    const rail = () => <UsageRail useMonitor={selector => selector({ running: 0, sessions: [], usage })} t={t} now={now}
      agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />
    const view = render(rail())
    const card = () => view.container.querySelector('button[data-agent="codex"]')!.textContent
    expect(card()).toContain('≥10K')
    usage = of(20_000)
    view.rerender(rail())
    expect(card()).toContain('20K')
    expect(card()).not.toContain('≥')
    usage = of(30_000)
    view.rerender(rail())
    expect(card()).toContain('20K')
  } finally { delete document.documentElement.dataset.foreground; vi.useRealTimers() }
})

it('过了午夜、用量还是昨天那份时，三家的 30 天合计都去掉移出的那天，写成「至少」', () => {
  const night = new Date(2026, 11, 25, 23, 59).getTime()
  const source = { tokens: 100_000, tokenScope: 'last30days', tokenObservedAt: night, cost: { amount: 10, currency: 'USD', kind: 'estimate', scope: 'last30days' },
    daily: [{ dayKey: '2026-11-26', tokens: 90_000, costUSD: 9 }, { dayKey: '2026-12-25', tokens: 10_000, costUSD: 1 }] } as const
  const text = (at: number) => {
    const view = render(<UsageRail usage={Object.fromEntries(dispatchSources.map(agent => [agent, source]))} t={t} now={at} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />)
    const cards = [...view.container.querySelectorAll('button[data-agent]')].map(card => card.textContent!)
    view.unmount()
    return cards
  }
  const before = text(night + 1_000), after = text(night + 120_000)
  expect(before).toHaveLength(3)
  for (const card of before) { expect(card).toContain('100K'); expect(card).not.toContain('≥') }
  for (const card of after) { expect(card).toContain('≥10K'); expect(card).not.toContain('100K') }
})

it('窗口看得见但不在最前面时，过了午夜马上去掉昨天的「今日」和移出 30 天的那天；当天的一份来了就换上，之后照旧停住；隐藏着过午夜的，再看见时也对', () => {
  const page = document.documentElement.dataset, night = new Date(2026, 11, 25, 23, 59).getTime(), day = (dayKey: string, tokens: number) => ({ dayKey, tokens, costUSD: tokens / 10_000 })
  const visible = (on: boolean) => act(() => { page.visible = String(on); window.dispatchEvent(new Event('monitor-visible')) })
  vi.useFakeTimers({ now: night })
  page.foreground = 'false'
  try {
    for (const hidden of [false, true]) {
      vi.setSystemTime(night)
      page.visible = String(!hidden)
      const of = (at: number, tokens: number, daily: object[]): MonitorUsageSnapshot => Object.fromEntries(dispatchSources.map(agent => [agent, {
        tokens, tokenScope: 'last30days', tokenObservedAt: at, daily, cost: { amount: tokens / 10_000, currency: 'USD', kind: 'estimate', scope: 'last30days' } }]))
      let usage = of(night, 100_000, [day('2026-11-26', 90_000), day('2026-12-25', 10_000)])
      const rail = () => <UsageRail useMonitor={selector => selector({ running: 0, sessions: [], usage })} t={t} now={night} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />
      const view = render(rail())
      const cards = () => [...view.container.querySelectorAll('button[data-agent]')].map(card => card.textContent!)
      for (const card of cards()) { expect(card).toContain('今日用量 10K'); expect(card).toContain('$10.00') }
      act(() => { vi.advanceTimersByTime(61_000) })
      if (hidden) visible(true)
      expect(cards()).toHaveLength(3)
      for (const card of cards()) { expect(card).toContain('今日用量 —'); expect(card).toContain('≥$1.00'); expect(card).not.toContain('$10.00') }
      act(() => { vi.advanceTimersByTime(8 * 3_600_000) })
      usage = of(Date.now(), 30_000, [day('2026-12-25', 10_000), day('2026-12-26', 20_000)])
      view.rerender(rail())
      for (const card of cards()) { expect(card).toContain('今日用量 20K'); expect(card).toContain('$3.00'); expect(card).not.toContain('≥') }
      usage = of(Date.now(), 90_000, [day('2026-12-26', 90_000)])
      view.rerender(rail())
      for (const card of cards()) expect(card).toContain('今日用量 20K')
      view.unmount()
    }
  } finally { delete page.foreground; delete page.visible; vi.useRealTimers() }
})

it('窗口不在最前面时换上的画面，按换上的那一刻算还有多久重置，不按上次在最前面的时候算', () => {
  document.documentElement.dataset.foreground = 'false'
  vi.useFakeTimers({ now })
  try {
    let usage: MonitorUsageSnapshot = { widgetState: 'pending' }
    const rail = () => <UsageRail useMonitor={selector => selector({ running: 0, sessions: [], usage })} t={t} now={now} agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />
    const view = render(rail())
    vi.setSystemTime(now + 2 * HOUR)
    usage = { codex: { quotas: [{ usedPercent: 51, windowMinutes: 10080, observedAt: now + 2 * HOUR, resetsAt: now + 5 * HOUR }] } }
    view.rerender(rail())
    expect(view.container.querySelector('button[data-agent="codex"] [data-window="week"]')!.textContent).toContain('3 小时后重置')
  } finally { delete document.documentElement.dataset.foreground; vi.useRealTimers() }
})

it('窗口不在前面时，还在读取的额度读到就显示，读到以后停在这一次', () => {
  document.documentElement.dataset.foreground = 'false'
  vi.useFakeTimers({ now })
  try {
    let usage: MonitorUsageSnapshot = { widgetState: 'pending' }
    const rail = () => <UsageRail useMonitor={selector => selector({ running: 0, sessions: [], usage })} t={t} now={now}
      agents={dispatchSources} running={idle} filter="all" onFilter={() => {}} />
    const view = render(rail())
    const week = () => view.container.querySelector('button[data-agent="codex"] [data-window="week"]')!.textContent
    expect(week()).toContain(zh['monitor.usageReading'])
    usage = { codex: { quotas: [quota(51, 10080, 5 * DAY)] } }
    view.rerender(rail())
    expect(week()).toContain('49%')
    usage = { codex: { quotas: [quota(60, 10080, 5 * DAY)] } }
    view.rerender(rail())
    expect(week()).toContain('49%')
  } finally { delete document.documentElement.dataset.foreground; vi.useRealTimers() }
})
