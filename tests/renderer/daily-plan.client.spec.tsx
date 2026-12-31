// @vitest-environment jsdom
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dailyStore } from '../../src/renderer/workbench/daily-store.ts'
import { DailyPlan } from '../../src/renderer/workbench/DailyPlan.tsx'
import { resetCommitteeMemory } from '../../src/renderer/workbench/DispatchCommittee.tsx'
import { DispatchPage } from '../../src/renderer/workbench/DispatchPage.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { CommitteeBridge, CommitteeCase, CommitteeSnapshot } from '../../src/shared/committee.ts'
import type { DailyBridge, DailyPlan as DailyPlanData } from '../../src/shared/daily-plan.ts'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (_, name) => String(params?.[name]))
const nowSec = Math.floor(Date.now() / 1000)

const makePlan = (override: Partial<DailyPlanData> = {}): DailyPlanData => ({
  version: 1,
  at: nowSec,
  id: '53d9',
  agreed: false,
  end: nowSec + 3600 * 12,
  agents: {
    claude: { left: 67, reset: nowSec + 3600 * 30, short: { left: 89, reset: nowSec + 3600 }, hit: false, plan: { start: 67, line: 38, advice: 38, renewed: false, keep: 50 } },
    codex: { left: 100, reset: nowSec + 3600 * 96, short: null, hit: false, plan: { start: 100, line: 86, advice: 86, renewed: false } },
    gemini: { left: 99, reset: nowSec + 3600 * 4, short: { left: 87, reset: nowSec + 3600 * 2 }, hit: false, plan: { start: 99, line: 10, advice: 10, renewed: false } },
    opus: { left: 100, reset: null, short: { left: 100, reset: null }, hit: false, plan: { start: 100, line: 86, advice: 86, renewed: false } },
  },
  kinds: [
    { kind: '风险', home: 'codex', now: 'codex', after: 'codex' },
    { kind: '审查', home: 'codex', now: 'codex', after: 'codex' },
    { kind: '常规', home: 'gemini', now: 'gemini', after: 'codex' },
    { kind: '排查', home: 'gemini', now: 'gemini', after: 'codex' },
    { kind: '界面', home: 'gemini', now: 'gemini', after: 'opus' },
    { kind: '文案', home: 'gemini', now: 'gemini', after: 'opus' },
  ],
  ...override,
})

const makeCase = (id: string, idea: string, stage: CommitteeCase['stage'] = 'asking'): CommitteeCase => ({
  id, idea, stage, at: Date.now(), questions: stage === 'asking' ? [{ id: '一', text: '给谁用？', options: ['自己'] }] : [], answers: [], seats: [], merger: 'claude', replies: {}, files: [], views: {}, picks: {},
})

const snapshot: CommitteeSnapshot = { home: '/项目', cases: [], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.dataset.visible = 'true'
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
})

afterEach(() => {
  cleanup()
  resetCommitteeMemory()
  delete document.documentElement.dataset.visible
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('没同意时点同意，先显示已经生效且隐藏操作按钮，读完最新额度后换新内容并聚焦调整按钮', async () => {
  const initial = makePlan({ agreed: false })
  const agreed = makePlan({ agreed: true })
  const nextRead = deferred<DailyPlanData | null>()
  const read = vi.fn<DailyBridge['read']>()
    .mockResolvedValueOnce(initial)
    .mockImplementationOnce(() => nextRead.promise)
  const agree = vi.fn<DailyBridge['agree']>().mockResolvedValueOnce({ ok: true })
  const need = vi.fn(async () => true), daily: DailyBridge = { arrange: async () => null, need, read, agree }
  await act(async () => { render(<DailyPlan daily={daily} t={t} />) })
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.need'))

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('daily.btn.agree') })) })
  expect(agree).toHaveBeenCalledWith('53d9', {})
  expect(need).toHaveBeenCalledTimes(1)
  // 保存后进入「已经生效」过渡态，隐藏按钮但下方照旧显示内容。
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.saving'))
  expect(screen.getByText(t('daily.desc.saving'))).not.toBeNull()
  expect(screen.queryByRole('button', { name: t('daily.btn.agree') })).toBeNull()
  expect(screen.queryByRole('button', { name: t('daily.btn.edit') })).toBeNull()
  expect(screen.getByText(t('daily.section.quota'))).not.toBeNull()

  await act(async () => { nextRead.resolve(agreed) })
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.ok'))
  expect(screen.queryByText(t('daily.stale'))).toBeNull()
  expect(document.activeElement).toBe(screen.getByRole('button', { name: t('daily.btn.edit') }))
})

it('同意成功后重读失败，转为暂时读不到额度，不再显示等你同意', async () => {
  const initial = makePlan({ agreed: false })
  const read = vi.fn<DailyBridge['read']>().mockResolvedValueOnce(initial).mockResolvedValueOnce(null)
  const agree = vi.fn<DailyBridge['agree']>().mockResolvedValueOnce({ ok: true })
  const daily: DailyBridge = { arrange: async () => null, need: async () => true, read, agree }
  await act(async () => { render(<DailyPlan daily={daily} t={t} />) })

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('daily.btn.agree') })) })
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.readFailed'))
  expect(screen.queryByText(t('daily.title.need'))).toBeNull()
})

it('调整时只提交改过的几家；未改项跟随后台刷新；一家都没改且已同意时不发请求', async () => {
  vi.useFakeTimers()
  const initial = makePlan({ agreed: true })
  const refreshed = makePlan({
    agreed: true,
    agents: {
      ...initial.agents,
      claude: { ...initial.agents.claude, plan: { ...initial.agents.claude.plan!, line: 33 } },
    },
  })
  const afterAgree = makePlan({
    agreed: true,
    agents: {
      ...refreshed.agents,
      codex: { ...refreshed.agents.codex, plan: { ...refreshed.agents.codex.plan!, line: 81 } },
    },
  })
  const read = vi.fn<DailyBridge['read']>()
    .mockResolvedValueOnce(initial)
    .mockResolvedValueOnce(refreshed)
    .mockResolvedValueOnce(afterAgree)
  const agree = vi.fn<DailyBridge['agree']>().mockResolvedValue({ ok: true })
  const daily: DailyBridge = { arrange: async () => null, need: async () => false, read, agree }
  await act(async () => { render(<DailyPlan daily={daily} t={t} />) })

  // 进入调整但一家都没改，点「就按这个」等同「不改了」，不发请求。
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.edit') }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('daily.btn.save') })) })
  expect(agree).not.toHaveBeenCalled()

  // 再进调整，仅改 Codex，等后台刷新到新计划（Claude 的 line 从 38 变为 33）。
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.edit') }))
  const moreCodex = screen.getByRole('button', { name: t('daily.btn.more', { name: 'Codex' }) })
  moreCodex.focus()
  fireEvent.click(moreCodex)
  expect(document.activeElement).toBe(moreCodex)
  expect(screen.getByText(t('daily.step.advice', { n: 14 }))).not.toBeNull()

  await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
  // 未改的 Claude 已更新为 33（67 - 33 = 34%），Codex 仍保留用户改的 81。
  const claudeRow = document.querySelector('[data-daily-agent="claude"]')!
  expect(claudeRow.textContent).toContain('今天最多用 34%')

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('daily.btn.save') })) })
  expect(agree).toHaveBeenCalledWith('53d9', { codex: 81 })
})

it('同意返回 ok:false 时重新读取并提示计划刚更新过', async () => {
  const first = makePlan({ id: '53d9', agreed: false })
  const second = makePlan({ id: 'a1b2', agreed: false })
  const read = vi.fn<DailyBridge['read']>().mockResolvedValueOnce(first).mockResolvedValueOnce(second)
  const agree = vi.fn<DailyBridge['agree']>().mockResolvedValueOnce({ ok: false })
  const daily: DailyBridge = { arrange: async () => null, need: async () => true, read, agree }
  await act(async () => { render(<DailyPlan daily={daily} t={t} />) })

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('daily.btn.agree') })) })
  expect(read).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('status').textContent).toContain(t('daily.stale'))
})

it('提交前发起的旧读取晚于提交成功返回时被丢弃；提交途中切走页签也照样收尾', async () => {
  vi.useFakeTimers()
  const initial = makePlan({ id: '53d9', agreed: false })
  const stalePending = deferred<DailyPlanData | null>()
  const agreePending = deferred<{ ok: boolean } | null>()
  const fresh = makePlan({ id: '53d9', agreed: true })
  const read = vi.fn<DailyBridge['read']>()
    .mockResolvedValueOnce(initial)
    .mockImplementationOnce(() => stalePending.promise)
    .mockResolvedValue(fresh)
  const agree = vi.fn<DailyBridge['agree']>().mockImplementationOnce(() => agreePending.promise)
  const need = vi.fn(async () => true), daily: DailyBridge = { arrange: async () => null, need, read, agree }

  const view = render(<DailyPlan daily={daily} t={t} />)
  await act(async () => {})
  // 触发一次定时刷新，让它在途。
  await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
  // 点同意，在同意返回前切走页签（卸载组件）。
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.agree') }))
  view.unmount()

  // 切走了也照样收尾：重查要不要他处理、重读额度；旧的读取晚到不算数。
  await act(async () => { agreePending.resolve({ ok: true }) })
  expect(need).toHaveBeenCalled()
  await act(async () => { stalePending.resolve(initial) })

  // 再切回来时必须重读新数据，不显示提交前的「等你同意」。
  const remounted = render(<DailyPlan daily={daily} t={t} />)
  expect(screen.queryByText(t('daily.title.need'))).toBeNull()
  await act(async () => {})
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.ok'))
  remounted.unmount()
})

it('旧内容提示用 plan.at、刚好 7 天后写下周几、调整中写快用完了，改着的 Claude 不写旧的预留线', async () => {
  vi.useFakeTimers()
  // 固定为 2026-12-29 10:00（周二）。
  const fixedNow = new Date(2026, 11, 29, 10, 0, 0)
  vi.setSystemTime(fixedNow)
  const atSec = Math.floor(new Date(2026, 11, 29, 9, 15, 0).getTime() / 1000)
  const sevenDaysLater = Math.floor(new Date(2027, 0, 5, 8, 27, 0).getTime() / 1000)
  const plan = makePlan({
    at: atSec,
    agreed: false,
    agents: {
      claude: { left: 67, reset: sevenDaysLater, short: null, hit: false, plan: { start: 67, line: 38, advice: 38, renewed: false, keep: 50 } },
      codex: { left: 91, reset: sevenDaysLater, short: null, hit: false, plan: { start: 100, line: 86, advice: 86, renewed: false } },
      gemini: { left: 50, reset: atSec + 3600, short: null, hit: false, plan: { start: 50, line: 60, advice: 50, renewed: false } },
      opus: { left: 100, reset: null, short: null, hit: false, plan: { start: 100, line: 86, advice: 86, renewed: false } },
    },
  })
  const read = vi.fn<DailyBridge['read']>().mockResolvedValueOnce(plan).mockResolvedValueOnce(null)
  const daily: DailyBridge = { arrange: async () => null, need: async () => true, read, agree: async () => null }
  await act(async () => { render(<DailyPlan daily={daily} t={t} />) })

  // 刚好 7 天后的 2027-01-05（周二）应显示「下周二 08:27」。
  expect(document.querySelector('[data-daily-agent="codex"]')!.textContent).toContain('下周二 08:27 重置')
  // line > start（60 > 50）夹住不报错，显示今天还能用 0%。
  expect(document.querySelector('[data-daily-agent="gemini"]')!.textContent).toContain('今天还能用 0%')

  // 定时刷新失败，旧内容提示时间应为 plan.at 的 09:15，而非 10:00。
  await act(async () => { await vi.advanceTimersByTimeAsync(300_000) })
  expect(screen.getByRole('status').textContent).toContain('09:15')

  // 进入调整：Codex left=91、line=86 → room=5，调整中应显示「快用完了」；正在改 Claude 时不写旧的预留线。
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.edit') }))
  expect(document.querySelector('[data-daily-agent="codex"]')!.textContent).toContain(t('daily.low'))
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.less', { name: 'Claude' }) }))
  expect(document.querySelector('[data-daily-agent="claude"]')!.textContent).not.toContain('只用来派活')
  // 今天已经不能用的，不能再少；多用一步从 0 起算。
  expect((screen.getByRole('button', { name: t('daily.btn.less', { name: 'Antigravity · Gemini' }) }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.more', { name: 'Antigravity · Gemini' }) }))
  expect(document.querySelector('[data-daily-agent="gemini"]')!.textContent).toContain('今天最多用 5%')
})

it('一家到线时的标题、换人说明和换回时间只按实际改派的那几家拼，跨日带上日期', async () => {
  vi.useFakeTimers()
  const fixedNow = new Date(2026, 11, 29, 10, 0, 0)
  vi.setSystemTime(fixedNow)
  const todayReset = Math.floor(new Date(2026, 11, 29, 13, 2, 0).getTime() / 1000)
  const tomorrowReset = Math.floor(new Date(2026, 11, 30, 8, 27, 0).getTime() / 1000)
  const movedPlan = makePlan({
    at: Math.floor(fixedNow.getTime() / 1000),
    agreed: true,
    agents: {
      ...makePlan().agents,
      // codex 发生改派（跨日明天重置）；gemini 也 hit 但没有活改派（今天 13:02 重置，不应出现在换回时间里）。
      codex: { left: 86, reset: tomorrowReset, short: null, hit: true, plan: { start: 100, line: 86, advice: 86, renewed: false } },
      gemini: { left: 10, reset: todayReset, short: null, hit: true, plan: { start: 99, line: 10, advice: 10, renewed: false } },
    },
    kinds: [
      { kind: '实测', home: 'codex', now: 'claude', after: 'claude' },
      { kind: '设计', home: 'codex', now: 'opus', after: 'opus' },
      { kind: '风险', home: 'codex', now: 'codex', after: 'codex' },
      { kind: '常规', home: 'gemini', now: 'gemini', after: 'codex' },
    ],
  })
  const dailyMoved: DailyBridge = { arrange: async () => null, need: async () => false, read: async () => movedPlan, agree: async () => null }
  await act(async () => { render(<DailyPlan daily={dailyMoved} t={t} />) })
  const topSummary = screen.getByRole('heading', { level: 1 }).nextElementSibling!.textContent!
  expect(topSummary).toContain('要反复测才能查清的问题由 Claude 自己做')
  expect(topSummary).toContain('要先想方案的新功能改派给 Antigravity 的 Claude')
  expect(topSummary).toContain('明天 08:27重置，到时重新安排')
  expect(topSummary).not.toContain('13:02')
  cleanup()

  const stayPlan = makePlan({
    agreed: true,
    agents: {
      ...makePlan().agents,
      codex: { left: 86, reset: tomorrowReset, short: null, hit: true, plan: { start: 100, line: 86, advice: 86, renewed: false } },
    },
    kinds: [
      { kind: '风险', home: 'codex', now: 'codex', after: 'codex' },
      { kind: '审查', home: 'codex', now: 'codex', after: 'codex' },
    ],
  })
  const dailyStay: DailyBridge = { arrange: async () => null, need: async () => false, read: async () => stayPlan, agree: async () => null }
  await act(async () => { render(<DailyPlan daily={dailyStay} t={t} />) })
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Codex今天的用完了')
  expect(screen.getByRole('heading', { level: 1 }).textContent).not.toContain('活已改派')
})

it('need 为 null 时没有页签；仅今日分工可用时仍显示调度入口且无页签；立项跳转是一次性的', async () => {
  const voice = { onHearing: () => () => {}, daily: { need: async () => null, read: async () => null, agree: async () => null } } as unknown as DispatchBridge
  render(<DispatchPage bridge={{} as CommitteeBridge} voice={voice} snapshot={snapshot} t={t} dailyNeed={null} />)
  expect(screen.queryByRole('tablist')).toBeNull()
  cleanup()

  // 仅今日分工可用（立项返回 null）时，调度入口仍显示，读屏为「调度，今日分工等你处理」，进去直接看今日分工无页签。
  const dailyOnly: DailyBridge = { arrange: async () => null, need: async () => true, read: async () => makePlan(), agree: async () => null }
  const dispatchOnly = {
    onHearing: () => () => {},
    roles: async () => null,
    committee: { onChange: () => () => {}, read: async () => null },
    daily: dailyOnly,
  } as unknown as DispatchBridge
  await act(async () => {
    render(<WorkbenchShell t={t} useActivity={pick => pick({} as never)} useMonitor={pick => pick({ sessions: [], running: 0 } as never)} dispatch={dispatchOnly}
      sessionOf={() => undefined} SessionProvider={({ children }: { children?: ReactNode }) => <>{children}</>} renderSlot={() => null} />)
  })
  const navOnly = screen.getByRole('button', { name: '调度，今日分工等你处理' })
  expect(navOnly.querySelector('[data-nav-mark]')).not.toBeNull()
  await act(async () => { fireEvent.click(navOnly) })
  expect(screen.queryByRole('tablist')).toBeNull()
  expect(document.querySelector('[data-daily-plan]')).not.toBeNull()
  cleanup()

  // 两者都可用时：记住上次停在「今日分工」；点左上「等你处理」或系统提醒一次性切到立项并消费掉，之后平时点「调度」恢复「今日分工」。
  let focus = (_key: string) => {}
  const snapWithWaiting: CommitteeSnapshot = { ...snapshot, cases: [makeCase('问', '小区拼车', 'asking')], waiting: ['问'] }
  const dailyBoth: DailyBridge = { arrange: async () => null, need: async () => false, read: async () => makePlan({ agreed: true }), agree: async () => null }
  const dispatchBoth = {
    onHearing: () => () => {},
    roles: async () => null,
    committee: { onChange: () => () => {}, read: async () => snapWithWaiting },
    onFocus: (hook: typeof focus) => { focus = hook; return () => {} },
    daily: dailyBoth,
  } as unknown as DispatchBridge
  await act(async () => {
    render(<WorkbenchShell t={t} useActivity={pick => pick({} as never)} useMonitor={pick => pick({ sessions: [], running: 0 } as never)} dispatch={dispatchBoth}
      sessionOf={() => undefined} SessionProvider={({ children }: { children?: ReactNode }) => <>{children}</>} renderSlot={() => null} />)
  })
  // 先去调度切到「今日分工」并离开到总览。
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.navWaiting') })) })
  const tabs = screen.getByRole('tablist')
  await act(async () => { fireEvent.click(within(tabs).getByRole('tab', { name: t('dispatch.tab.daily') })) })
  expect(document.querySelector('[data-daily-plan]')).not.toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('monitor.overview') })) })

  // 入口 1：点左上「等你处理」→ 一次性切到立项。
  await act(async () => { fireEvent.click(document.querySelector<HTMLButtonElement>('[data-autoloop-count]')!) })
  expect(document.querySelector('[data-committee]')).not.toBeNull()
  expect(document.querySelector('[data-daily-plan]')).toBeNull()

  // 离开再到「调度」→ 恢复上次记住的「今日分工」。
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('monitor.overview') })) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.navWaiting') })) })
  expect(document.querySelector('[data-daily-plan]')).not.toBeNull()

  // 入口 2：点系统提醒 → 一次性切到立项，再切总览后点「调度」仍恢复「今日分工」。
  await act(async () => { focus('committee:问') })
  expect(document.querySelector('[data-committee]')).not.toBeNull()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('monitor.overview') })) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('dispatch.navWaiting') })) })
  expect(document.querySelector('[data-daily-plan]')).not.toBeNull()
})

it('左栏的标记只为今日分工亮着时，点「调度」就到今日分工，正停在立项也一样；立项也在等时照旧', async () => {
  const open = async (waiting: string[]) => {
    cleanup()
    localStorage.setItem('dsh-dispatch-tab', 'cases')
    const bridge = {
      onHearing: () => () => {}, roles: async () => null,
      committee: { onChange: () => () => {}, read: async () => ({ ...snapshot, cases: [makeCase('问', '小区拼车', 'asking')], waiting }) },
      daily: { need: async () => true, read: async () => makePlan(), agree: async () => null },
    } as unknown as DispatchBridge
    await act(async () => {
      render(<WorkbenchShell t={t} useActivity={pick => pick({} as never)} useMonitor={pick => pick({ sessions: [], running: 0 } as never)} dispatch={bridge}
        sessionOf={() => undefined} SessionProvider={({ children }: { children?: ReactNode }) => <>{children}</>} renderSlot={() => null} />)
    })
    const enter = () => act(async () => { fireEvent.click(screen.getByRole('button', { name: t(waiting.length ? 'dispatch.navBoth' : 'dispatch.navDaily') })) })
    await enter()
    return enter
  }
  const daily = () => document.querySelector('[data-daily-plan]') !== null
  const enter = await open([])
  expect(daily()).toBe(true)
  await act(async () => { fireEvent.click(within(screen.getByRole('tablist')).getByRole('tab', { name: t('dispatch.tab.cases') })) })
  expect(daily()).toBe(false)
  await enter()
  expect(daily()).toBe(true)
  await open(['问'])
  expect(daily()).toBe(false)
})

it('切走页签、偶尔没问到都不丢正在调的数；过期的计划不能再点', async () => {
  vi.useFakeTimers()
  const need = vi.fn<DailyBridge['need']>().mockResolvedValueOnce(false).mockResolvedValue(null)
  const plan = makePlan({ agreed: true, end: Math.floor(Date.now() / 1000) + 600 })
  const read = vi.fn<DailyBridge['read']>().mockResolvedValueOnce(plan).mockResolvedValueOnce(plan).mockResolvedValue(null)
  const daily: DailyBridge = { arrange: async () => null, need, read, agree: async () => null }, store = dailyStore(daily)
  await act(async () => { await store.recheck() })
  const view = render(<DailyPlan daily={daily} t={t} />)
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.edit') }))
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.more', { name: 'Codex' }) }))
  view.unmount()
  await act(async () => { await store.recheck() })
  expect(store.get().need).toBe(false)
  render(<DailyPlan daily={daily} t={t} />)
  await act(async () => {})
  expect(document.querySelector('[data-daily-agent="codex"]')!.textContent).toContain('今天最多用 19%')

  vi.setSystemTime(Date.now() + 700_000)
  await act(async () => { await store.recheck() })
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.readFailed'))
  expect(screen.queryByRole('button')).toBeNull()
})

it('四家都到线只说停派；都读不到时不能提交正在调的数', async () => {
  const base = makePlan({ agreed: true })
  const each = (change: object) => Object.fromEntries(Object.entries(base.agents).map(([name, item]) => [name, { ...item, ...change }])) as DailyPlanData['agents']
  const stopped = { ...base, agents: each({ hit: true }) }, unread = { ...base, agents: each({ left: null }) }
  const read = vi.fn<DailyBridge['read']>().mockResolvedValueOnce(stopped).mockResolvedValueOnce(unread)
  const daily: DailyBridge = { arrange: async () => null, need: async () => true, read, agree: async () => null }
  render(<DailyPlan daily={daily} t={t} />)
  await act(async () => {})
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.allHit'))
  expect(screen.getAllByText(t('daily.hit.all'))).toHaveLength(4)
  expect(screen.queryByText(/用完后/u)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.relax') }))
  expect(screen.queryByText(t('daily.low'))).toBeNull()
  await act(async () => { await dailyStore(daily).load() })
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.unread'))
  expect(screen.queryByRole('button', { name: t('daily.btn.save') })).toBeNull()
  expect(document.body.textContent).not.toContain('用完后')
})

it('偶尔缺一家的线或缺编号，正在调的数还在；换了计划也留着；没认的计划不能再点', async () => {
  const plan = makePlan({ agreed: true }), other = makePlan({ id: 'a1b2c3d4', agreed: true })
  const noCodex = { ...plan, agents: { ...plan.agents, codex: { ...plan.agents.codex, plan: null } } }
  const pending = deferred<DailyPlanData | null>()
  const read = vi.fn<DailyBridge['read']>().mockResolvedValueOnce(plan).mockResolvedValueOnce(noCodex).mockResolvedValueOnce({ ...plan, id: null })
    .mockResolvedValueOnce(plan).mockImplementationOnce(() => pending.promise).mockResolvedValue(other)
  const agree = vi.fn<DailyBridge['agree']>().mockResolvedValue({ ok: false })
  const daily: DailyBridge = { arrange: async () => null, need: async () => false, read, agree }, store = dailyStore(daily)
  render(<DailyPlan daily={daily} t={t} />)
  await act(async () => {})
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.edit') }))
  fireEvent.click(screen.getByRole('button', { name: t('daily.btn.more', { name: 'Codex' }) }))
  for (let i = 0; i < 3; i++) {
    await act(async () => { await store.load() })
    expect(store.get().editing).toEqual({ codex: 81 })
    // 缺着它的线时不能保存，免得悄悄少交一家。
    if (i === 0) {
      expect((screen.getByRole('button', { name: t('daily.btn.save') }) as HTMLButtonElement).disabled).toBe(true)
      await act(async () => { await store.agree() })
      expect(agree).not.toHaveBeenCalled()
    }
  }
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('daily.btn.save') })) })
  expect(agree).toHaveBeenCalledWith('53d9', { codex: 81 })
  expect(screen.queryByRole('button')).toBeNull()
  await act(async () => { pending.resolve(other) })
  expect(screen.getByText(t('daily.stale'))).not.toBeNull()
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.edit'))
  // 他调的数还在，再点一次用的是新编号。
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('daily.btn.save') })) })
  expect(agree).toHaveBeenLastCalledWith('a1b2c3d4', { codex: 81 })
})

it('正在立项里时才查到今日分工，只多出页签，不切走', () => {
  localStorage.setItem('dsh-dispatch-tab', 'daily')
  const committee = { onChange: () => () => {}, read: async () => null } as unknown as CommitteeBridge
  const voice = { onHearing: () => () => {}, daily: { need: async () => null, read: async () => null, agree: async () => null } } as unknown as DispatchBridge
  const page = (need: boolean | null) => <DispatchPage bridge={committee} voice={voice} snapshot={snapshot} t={t} dailyNeed={need} />
  const view = render(page(null)), box = document.querySelector('[data-committee]')
  expect(box).not.toBeNull()
  view.rerender(page(true))
  expect(screen.getByRole('tablist')).not.toBeNull()
  expect(document.querySelector('[data-committee]')).toBe(box)
})

/** 简明 CSS 选择器特异性计算（[id, class/attr/pseudo-class, element]）。 */
function specificity(selector: string): [number, number, number] {
  const cleaned = selector.replace(/:where\([^)]*\)/gu, '').replace(/:not\(([^)]*)\)/gu, ' $1 ')
  const ids = (cleaned.match(/#[a-zA-Z_-][\w-]*/gu) ?? []).length
  const classes = (cleaned.match(/\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|:(?!:)[a-zA-Z_-][\w-]*/gu) ?? []).length
  const elements = (cleaned.replace(/#[a-zA-Z_-][\w-]*|\.[a-zA-Z_-][\w-]*|\[[^\]]+\]|::?[a-zA-Z_-][\w-]*(?:\([^)]*\))?/gu, ' ')
    .match(/\b[a-zA-Z][\w-]*/gu) ?? []).length
  return [ids, classes, elements]
}

function compareSpec(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
}

it('守卫：在 .dispatch 外壳里主按钮、页签和刻度不被通用选择器盖掉，窄屏复用 cases 容器', () => {
  const dispatchCss = readFileSync('src/renderer/workbench/DispatchPage.module.css', 'utf8')
  const dailyCss = readFileSync('src/renderer/workbench/DailyPlan.module.css', 'utf8')
  const shellCss = readFileSync('src/renderer/workbench/DispatchShell.module.css', 'utf8')

  const findRule = (cssText: string, pattern: RegExp) => {
    const match = cssText.match(pattern)
    expect(match, `未找到样式规则 ${pattern}`).not.toBeNull()
    return match!
  }

  // .dispatch button 是 (0, 1, 1)
  const dispatchBtnSpec = specificity(findRule(dispatchCss, /(\.dispatch\s+button)\s*\{[^}]*color:\s*inherit/u)[1]!)
  const dailyBtnSpec = specificity(findRule(dailyCss, /([^\n{}]*\.btn)\s*\{[^}]*font-size:\s*14px/u)[1]!.trim())
  const dailyMainSpec = specificity(findRule(dailyCss, /([^\n{}]*\.main)\s*\{[^}]*color:\s*var\(--s-bg\)/u)[1]!.trim())
  const shellTabSpec = specificity(findRule(shellCss, /([^\n{}]*\.tab)\s*\{[^}]*font-size:\s*15px/u)[1]!.trim())
  const barSpanSpec = specificity(findRule(dailyCss, /(\.bar\s+span)\s*\{[^}]*top:\s*0/u)[1]!)
  const barTickSpec = specificity(findRule(dailyCss, /([^\n{}]*\.tick)\s*\{[^}]*top:\s*-5px/u)[1]!.trim())

  expect(compareSpec(dailyMainSpec, dispatchBtnSpec), '.main 优先级必须高于 .dispatch button').toBeGreaterThan(0)
  expect(compareSpec(dailyBtnSpec, dispatchBtnSpec), '.btn 优先级必须高于 .dispatch button').toBeGreaterThan(0)
  expect(compareSpec(shellTabSpec, dispatchBtnSpec), '.tab 优先级必须高于 .dispatch button').toBeGreaterThan(0)
  expect(compareSpec(barTickSpec, barSpanSpec), '.tick 优先级必须高于 .bar span').toBeGreaterThan(0)

  // 窄屏容器查询复用外层 .shell 的 cases 容器（700 分界），不在 .wrap 上另开 daily 容器。
  expect(dailyCss).not.toMatch(/container:\s*daily/u)
  expect(dailyCss).toMatch(/@container\s+cases\s*\(\s*max-width:\s*699px\s*\)/u)
})

const normal = { mode: 'normal', until: null, reset: false } as const
const plain = { claude: normal, codex: normal, antigravity: normal }
const row = (family: string) => within(document.querySelector<HTMLElement>(`[data-daily-mode][data-daily-agent="${family}"]`)!)
const showModes = async (plan: DailyPlanData, reply: { ok: boolean } | null = { ok: true }) => {
  const read = vi.fn<DailyBridge['read']>().mockResolvedValue(plan), arrange = vi.fn<DailyBridge['arrange']>().mockResolvedValue(reply)
  const daily: DailyBridge = { need: async () => false, read, agree: async () => ({ ok: true }), arrange }
  await act(async () => { render(<DailyPlan daily={daily} t={t} />) })
  return { read, arrange }
}

it('点主力马上生效，默认到明早 9 点；原来的主力让出来，读额度时还能接着点', async () => {
  const at = nowSec + 3600 * 20
  const { read, arrange } = await showModes(makePlan({ agreed: true, modes: { ...plain, antigravity: { mode: 'main', until: at, reset: false } } }))
  const later = deferred<DailyPlanData | null>()
  read.mockImplementation(() => later.promise)
  await act(async () => { fireEvent.click(row('codex').getByRole('button', { name: t('daily.mode.main') })) })
  const [family, choice] = arrange.mock.calls[0]!
  expect([family, choice.mode, choice.reset, new Date(choice.until! * 1000).getHours()]).toEqual(['codex', 'main', false, 9])
  expect(row('codex').getByRole('button', { name: t('daily.mode.main') }).getAttribute('aria-pressed')).toBe('true')
  expect(row('ag').getByRole('button', { name: t('daily.mode.normal') }).getAttribute('aria-pressed')).toBe('true')
  expect(row('codex').getByText(t('daily.modeHint.mainPlain'))).not.toBeNull() // 新的线还没读到，不写数
  await act(async () => { fireEvent.click(row('claude').getByRole('button', { name: t('daily.mode.less') })) })
  expect(arrange).toHaveBeenCalledTimes(2)
})

it('Claude 没有停用；停用 Codex 时写明哪些活先等着；旧脚本不显示这一块', async () => {
  await showModes(makePlan({ agreed: true, modes: { ...plain, codex: { mode: 'off', until: nowSec + 7200, reset: false } },
    kinds: [{ kind: '审查', home: 'codex', now: 'codex', after: 'codex', wait: true }, { kind: '常规', home: 'codex', now: 'gemini', after: 'gemini' }] }))
  expect(row('claude').queryByRole('button', { name: t('daily.mode.off') })).toBeNull()
  expect(screen.getByText(t('daily.offState'))).not.toBeNull()
  expect(screen.getByText(t('daily.who.wait', { kinds: t('daily.kind.审查') }))).not.toBeNull()
  cleanup()
  await showModes(makePlan({ agreed: true }))
  expect(screen.queryByText(t('daily.section.modes'))).toBeNull()
})

it('可以改到重置后，或自己定时间；过去的时间不能定', async () => {
  const reset = nowSec + 3600 * 96
  const { arrange } = await showModes(makePlan({ agreed: true, modes: { ...plain, codex: { mode: 'main', until: nowSec + 7200, reset: false } } }))
  const until = () => row('codex').getByLabelText(t('daily.until.label', { name: 'Codex' }))
  await act(async () => { fireEvent.change(until(), { target: { value: 'reset' } }) })
  expect(arrange).toHaveBeenLastCalledWith('codex', { mode: 'main', until: reset, reset: true })
  await act(async () => { fireEvent.change(until(), { target: { value: 'custom' } }) })
  const input = row('codex').getByLabelText(t('daily.until.pick', { name: 'Codex' })), set = () => row('codex').getByRole<HTMLButtonElement>('button', { name: t('daily.until.set') })
  await act(async () => { fireEvent.change(input, { target: { value: '2020-01-01T09:00' } }) })
  expect(set().disabled).toBe(true)
  const at = new Date(Date.now() + 5 * 3_600_000); at.setSeconds(0, 0)
  const pad = (n: number) => String(n).padStart(2, '0')
  await act(async () => { fireEvent.change(input, { target: { value: `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}T${pad(at.getHours())}:${pad(at.getMinutes())}` } }) })
  await act(async () => { fireEvent.click(set()) })
  expect(arrange).toHaveBeenLastCalledWith('codex', { mode: 'main', until: at.getTime() / 1000, reset: false })
})

it('页面开着跨过早上 6 点，选「今天 9 点」存的还是今天 9 点', async () => {
  const early = new Date(2027, 0, 6, 5, 59).getTime(), nine = new Date(2027, 0, 6, 9).getTime() / 1000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(early)
  try {
    const { arrange } = await showModes(makePlan({ agreed: true, at: early / 1000, end: early / 1000 + 86_400, modes: { ...plain, codex: { mode: 'off', until: nine + 7200, reset: false } } }))
    clock.mockReturnValue(early + 120_000)
    const select = row('codex').getByLabelText(t('daily.until.label', { name: 'Codex' }))
    await act(async () => { fireEvent.change(select, { target: { value: 'morning' } }) })
    expect(arrange).toHaveBeenLastCalledWith('codex', { mode: 'off', until: nine, reset: false })
  } finally { clock.mockRestore() }
})

it('没改成时说一声，不假装生效', async () => {
  await showModes(makePlan({ agreed: true, modes: plain }), null)
  await act(async () => { fireEvent.click(row('codex').getByRole('button', { name: t('daily.mode.off') })) })
  expect(row('codex').getByRole('button', { name: t('daily.mode.normal') }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByText(t('daily.agreeFailed'))).not.toBeNull()
})

it('停用的那家不算在内：其余都到线就算全到线', async () => {
  const plan = makePlan({ agreed: true, modes: { ...plain, codex: { mode: 'off', until: nowSec + 7200, reset: false } } })
  for (const agent of ['claude', 'gemini', 'opus'] as const) plan.agents[agent] = { ...plan.agents[agent], hit: true }
  await showModes(plan)
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(t('daily.title.allHit'))
})

it('换了安排但没读到额度：页面留着，还能接着改', async () => {
  const { read } = await showModes(makePlan({ agreed: true, modes: plain }))
  read.mockResolvedValue(null)
  await act(async () => { fireEvent.click(row('codex').getByRole('button', { name: t('daily.mode.off') })) })
  const normalButton = row('codex').getByRole<HTMLButtonElement>('button', { name: t('daily.mode.normal') })
  expect(normalButton.disabled).toBe(false)
  expect(row('codex').getByRole('button', { name: t('daily.mode.off') }).getAttribute('aria-pressed')).toBe('true')
})

it('安排到点了，例行检查时重新读一次', async () => {
  const plan = makePlan({ agreed: true, modes: { ...plain, codex: { mode: 'off', until: nowSec - 1, reset: false } } })
  const read = vi.fn<DailyBridge['read']>().mockResolvedValueOnce(plan).mockResolvedValue(makePlan({ agreed: true, modes: plain }))
  const daily: DailyBridge = { arrange: async () => null, need: async () => false, read, agree: async () => null }
  await act(async () => { render(<DailyPlan daily={daily} t={t} />) })
  await act(async () => { await dailyStore(daily).recheck() })
  expect(row('codex').getByRole('button', { name: t('daily.mode.normal') }).getAttribute('aria-pressed')).toBe('true')
})

it('从菜单栏第一次点开今日分工，还没查到也不落回总览；期间去了别处就不再拉回来', async () => {
  for (const leave of [false, true]) {
    cleanup()
    let focus = (_key: string) => {}, answer = (_need: boolean) => {}
    const slow = new Promise<boolean>(done => { answer = done })
    const daily: DailyBridge = { arrange: async () => null, need: () => slow, read: async () => makePlan(), agree: async () => null }
    const dispatch = { onHearing: () => () => {}, roles: async () => null, committee: { onChange: () => () => {}, read: async () => null },
      onFocus: (hook: typeof focus) => { focus = hook; return () => {} }, daily } as unknown as DispatchBridge
    await act(async () => { render(<WorkbenchShell t={t} useActivity={pick => pick({} as never)} useMonitor={pick => pick({ sessions: [], running: 0 } as never)} dispatch={dispatch}
      sessionOf={() => undefined} SessionProvider={({ children }: { children?: ReactNode }) => <>{children}</>} renderSlot={() => null} />) })
    await act(async () => { focus('daily') })
    if (leave) await act(async () => { fireEvent.click(screen.getByRole('button', { name: t('monitor.overview') })) })
    await act(async () => { answer(true) })
    expect(document.querySelector('[data-daily-plan]') !== null).toBe(!leave)
  }
})
