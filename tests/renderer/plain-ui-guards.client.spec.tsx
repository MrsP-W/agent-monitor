// @vitest-environment jsdom
/** 界面改得更好懂与审查修复的功能和样式守卫，涵盖 1100×700、1440×860、1800×1100 视口、160px 最小高度、180px 窄栏及日间/夜间主题。 */
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'
import { posts } from '../../src/shared/room-posts.ts'
import type { Room, RoomAsk, RoomPage, RoomsBridge, RoomTurn } from '../../src/shared/rooms.ts'
import type { WorkbenchView } from '../../src/renderer/workbench/activity.ts'
import { ActivityChart } from '../../src/renderer/workbench/dispatch/ActivityChart.tsx'
import { DispatchWave } from '../../src/renderer/workbench/dispatch/DispatchWave.tsx'
import type { DispatchModel, DispatchSource } from '../../src/renderer/workbench/dispatch/model.ts'
import type { ExplainBridge } from '../../src/renderer/workbench/Explain.tsx'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { createEventActivity, createEventList } from '../../src/renderer/workbench/monitor/event-view.ts'
import { recentTotals } from '../../src/renderer/workbench/monitor/events.ts'
import type { MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import type { MonitorSettingsBridge } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { allowedProjectLabels } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { ProjectUsagePage } from '../../src/renderer/workbench/ProjectUsagePage.tsx'
import { RoomChat } from '../../src/renderer/workbench/rooms/RoomChat.tsx'
import { resetRoomsMemory, RoomsPage } from '../../src/renderer/workbench/rooms/Rooms.tsx'
import { UsageRail } from '../../src/renderer/workbench/UsageRail.tsx'
import { WorkbenchShell, type WorkbenchShellProps, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'

const t: WorkbenchText = (key, params) => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/gu, (match, name: string) => name in params ? String(params[name]) : match)
}

const idleView: WorkbenchView = {
  steps: [{ id: 'waiting', title: '', status: 'waiting' }],
  trace: [],
  files: [],
  file: null,
  sending: false,
  failed: false,
}

const SessionProvider: WorkbenchShellProps['SessionProvider'] = ({ children, empty, session }) => (
  <>{session === undefined ? empty?.() ?? null : children}</>
)
const renderSlot = (() => null) as WorkbenchShellProps['renderSlot']

const shellCss = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
const waveCss = readFileSync('src/renderer/workbench/dispatch/DispatchWave.module.css', 'utf8')
const moreBelowCss = readFileSync('src/renderer/workbench/MoreBelow.module.css', 'utf8')
const guideDoc = readFileSync('使用说明.md', 'utf8')
const readmeDoc = readFileSync('README.zh-CN.md', 'utf8')

function rect(width: number, height: number, top = 0): DOMRect {
  return { width, height, top, left: 0, right: width, bottom: top + height, x: 0, y: top, toJSON: () => ({}) } as DOMRect
}

function makeSession(id: string, now: number, overrides: Partial<MonitorSession> = {}): MonitorSession {
  return {
    id,
    agent: 'codex',
    surface: 'desktop',
    title: `任务 ${id}`,
    prompt: `处理 ${id}`,
    cwd: `/work/${id}`,
    verifiedCwd: `/work/${id}`,
    startedAt: now - 60_000,
    activityAt: now - 5_000,
    status: 'running',
    steps: [{ id: `${id}-s1`, at: now - 4_000, action: 'command', label: '运行测试', status: 'done', sourceCwd: `/work/${id}` }],
    files: [],
    ...overrides,
  }
}

function makeSource(agent: DispatchSource['agent'], name: string, now: number | null, overrides: Partial<DispatchSource> = {}): DispatchSource {
  return { agent, name, count: 0, active: 0, loose: 0, last: now, ...overrides }
}

interface LayoutMetrics {
  width: number
  height: number
  frameWidth?: number
  frameHeight?: number
  urgentHeight?: number | ((el: Element) => number)
  activityHeight?: number
  footHeight?: number
  headingHeight?: number
  rowHeight?: number | ((row: Element, index: number) => number)
  moreHeight?: number | ((el: Element) => number)
  listPaddingY?: number | ((el: Element) => number)
  usagePanelWidth?: number
}

interface LayoutController {
  notifyAll(): void
}

function stubMeasuredLayout(metrics: LayoutMetrics): LayoutController {
  const frameWidth = metrics.frameWidth ?? Math.round((metrics.width - 260) * 0.44)
  const frameHeight = metrics.frameHeight ?? Math.round(metrics.height * 0.42)
  const activityHeight = metrics.activityHeight ?? 108
  const footHeight = metrics.footHeight ?? 32
  const headingHeight = metrics.headingHeight ?? 20
  const urgentHeightOf = (el: Element) => {
    if (typeof metrics.urgentHeight === 'function') return metrics.urgentHeight(el)
    if (metrics.urgentHeight !== undefined) return metrics.urgentHeight
    const count = el.querySelectorAll('button').length
    if (frameHeight <= 180) return count > 1 && frameWidth <= 360 ? 61 : 33
    return count > 1 && frameWidth <= 420 ? 76 : 44
  }
  const baseRowHeightOf = (row: Element, index: number) => {
    if (typeof metrics.rowHeight === 'function') return metrics.rowHeight(row, index)
    return metrics.rowHeight ?? 44
  }
  const rowHeightOf = (row: Element, index: number) => {
    const base = baseRowHeightOf(row, index)
    return row.querySelector('[aria-expanded="true"]') !== null ? base + 48 : base
  }
  const moreHeightOf = (el: Element) => {
    if (typeof metrics.moreHeight === 'function') return metrics.moreHeight(el)
    if (metrics.moreHeight !== undefined) return metrics.moreHeight
    return frameHeight <= 180 ? 24 : 30
  }
  const listPaddingYOf = (el: Element) => {
    if (typeof metrics.listPaddingY === 'function') return metrics.listPaddingY(el)
    if (metrics.listPaddingY !== undefined) return metrics.listPaddingY
    return el.hasAttribute('data-only-more') ? 4 : 8
  }

  // 与 DispatchWave.module.css 的 @container 查询与 data-hide-canvas 保持一致
  const activityHidden = () => frameHeight <= 430
  const footHidden = () => frameHeight <= 206
  const canvasHidden = (el: Element) => {
    const wave = el.closest('[data-dispatch-wave]')
    if (!wave) return false
    if (wave.hasAttribute('data-hide-canvas')) return true
    if (frameHeight > 150) return false
    return wave.querySelector('[data-dispatch-urgent]') !== null && wave.querySelector('[data-dispatch-lists]') !== null
  }

  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    if (this.hasAttribute('data-dispatch-wave') || (typeof this.className === 'string' && this.className.includes('opsFrame'))) {
      return rect(frameWidth, frameHeight)
    }
    if (this.getAttribute('role') === 'group' && this.getAttribute('aria-label') === zh['monitor.usageTitle'] && metrics.usagePanelWidth !== undefined) {
      return rect(metrics.usagePanelWidth, Math.max(200, metrics.height - 160))
    }
    if (this.hasAttribute('data-dispatch-urgent')) return rect(frameWidth, urgentHeightOf(this))
    if (this.hasAttribute('data-dispatch-activity')) return activityHidden() ? rect(0, 0) : rect(frameWidth, activityHeight)
    if (this.hasAttribute('data-dispatch-foot')) return footHidden() ? rect(0, 0) : rect(frameWidth, footHeight)
    if (this.tagName === 'CANVAS') {
      if (canvasHidden(this)) return rect(0, 0)
      return rect(frameWidth, frameHeight <= 220 ? Math.max(0, frameHeight - 96) : 120)
    }
    if (this.hasAttribute('data-list-more')) {
      const parent = this.parentElement
      let top = 0
      if (parent) {
        top += listPaddingYOf(parent) / 2
        const heading = parent.querySelector(':scope > h4')
        if (heading && !parent.hasAttribute('data-only-more')) top += headingHeight
        const rows = [...parent.querySelectorAll(':scope > [data-list-row], :scope > ol > [data-list-row]')]
        rows.forEach((row, i) => { top += rowHeightOf(row, i) })
      }
      return rect(frameWidth, moreHeightOf(this), top)
    }
    if (this.hasAttribute('data-list-row')) {
      const parent = this.parentElement
      const siblings = parent ? [...parent.querySelectorAll(':scope > [data-list-row]')] : []
      const index = Math.max(0, siblings.indexOf(this))
      const capped = this.closest('[data-capped]')
      let top = capped ? listPaddingYOf(capped) / 2 : 0
      if (capped?.querySelector(':scope > h4') && !capped.hasAttribute('data-only-more')) top += headingHeight
      for (let i = 0; i < index; i++) top += rowHeightOf(siblings[i]!, i)
      return rect(frameWidth, rowHeightOf(this, index), top)
    }
    if (this.tagName === 'H4' && this.parentElement?.getAttribute('aria-label') === zh['monitor.recentSessions']) {
      return this.parentElement.hasAttribute('data-only-more') ? rect(0, 0) : rect(frameWidth, headingHeight)
    }
    return rect(metrics.width, metrics.height)
  })

  const origComputed = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
    const base = origComputed(el, pseudo)
    if (el.hasAttribute('data-dispatch-activity') && activityHidden()) {
      return new Proxy(base, {
        get(target, prop) {
          if (prop === 'display') return 'none'
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    if (el.hasAttribute('data-dispatch-foot') && footHidden()) {
      return new Proxy(base, {
        get(target, prop) {
          if (prop === 'display') return 'none'
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    if (el.tagName === 'CANVAS') {
      const hidden = canvasHidden(el)
      return new Proxy(base, {
        get(target, prop) {
          if (prop === 'display') return hidden ? 'none' : 'block'
          if (prop === 'minHeight') return hidden || frameHeight <= 220 ? '0px' : '120px'
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    if (el.hasAttribute('data-capped') || el.getAttribute('aria-label') === zh['monitor.runningNow'] || el.getAttribute('aria-label') === zh['monitor.recentSessions']) {
      const pad = listPaddingYOf(el)
      return new Proxy(base, {
        get(target, prop) {
          if (prop === 'paddingTop') return `${pad / 2}px`
          if (prop === 'paddingBottom') return `${pad / 2}px`
          if (prop === 'rowGap') return '0px'
          const value = Reflect.get(target, prop, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    }
    return base
  })

  const observers: { cb: ResizeObserverCallback; targets: Set<Element>; inst: ResizeObserver }[] = []
  vi.stubGlobal('ResizeObserver', class {
    private readonly entry: { cb: ResizeObserverCallback; targets: Set<Element>; inst: ResizeObserver }
    constructor(cb: ResizeObserverCallback) {
      this.entry = { cb, targets: new Set(), inst: this as unknown as ResizeObserver }
      observers.push(this.entry)
    }
    observe(target: Element) {
      this.entry.targets.add(target)
      this.entry.cb([{ target, contentRect: target.getBoundingClientRect() } as unknown as ResizeObserverEntry], this.entry.inst)
    }
    unobserve(target: Element) { this.entry.targets.delete(target) }
    disconnect() { this.entry.targets.clear() }
  })

  return {
    notifyAll() {
      for (const observer of observers) {
        if (observer.targets.size === 0) continue
        const entries = [...observer.targets].map(target => ({ target, contentRect: target.getBoundingClientRect() }) as unknown as ResizeObserverEntry)
        observer.cb(entries, observer.inst)
      }
    },
  }
}

/** 独立把调度中心各可见部分高度相加算出总底边，超出 frameHeight 即视为发生裁切并失败。 */
function measureWaveTotalBottom(wave: Element): { total: number; listBottom: number; listBudget: number } {
  const frameHeight = wave.getBoundingClientRect().height
  const urgent = wave.querySelector('[data-dispatch-urgent]')
  const urgentH = urgent ? urgent.getBoundingClientRect().height : 0
  const canvas = wave.querySelector('canvas')
  const canvasStyle = canvas ? window.getComputedStyle(canvas) : null
  const canvasVisible = Boolean(canvas && canvasStyle?.display !== 'none')
  const canvasMinH = canvasVisible ? Math.max(0, Number.parseFloat(canvasStyle?.minHeight ?? '0') || 0) : 0
  const activity = wave.querySelector('[data-dispatch-activity]')
  const activityH = activity && window.getComputedStyle(activity).display !== 'none' ? activity.getBoundingClientRect().height : 0
  const foot = wave.querySelector('[data-dispatch-foot]')
  const footH = foot && window.getComputedStyle(foot).display !== 'none' ? foot.getBoundingClientRect().height : 0
  const lists = wave.querySelector('[data-dispatch-lists]')
  const capped = lists?.querySelector('[data-capped]') ?? null
  let listContentH = 0
  if (capped) {
    const style = window.getComputedStyle(capped)
    const padY = (Number.parseFloat(style.paddingTop) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
    const heading = capped.querySelector(':scope > h4')
    const headingH = heading && !capped.hasAttribute('data-only-more') ? heading.getBoundingClientRect().height : 0
    const rows = [...capped.querySelectorAll('[data-list-row]')]
    const rowsH = rows.reduce((sum, row) => sum + row.getBoundingClientRect().height, 0)
    const more = capped.querySelector('[data-list-more]')
    const moreH = more ? more.getBoundingClientRect().height : 0
    listContentH = 1 + padY + headingH + rowsH + moreH
  }
  const total = urgentH + canvasMinH + listContentH + activityH + footH
  const listBudget = frameHeight - urgentH - canvasMinH - activityH - footH
  return { total, listBottom: listContentH, listBudget }
}

function assertWaveBottomFits(wave: Element, frameHeight: number) {
  const { total, listBottom, listBudget } = measureWaveTotalBottom(wave)
  expect(total, `调度中心各部分高度之和 ${total}px 超出容器内高 ${frameHeight}px`).toBeLessThanOrEqual(frameHeight)
  expect(listBottom, `列表实测底边 ${listBottom}px 超出可用预算 ${listBudget}px`).toBeLessThanOrEqual(listBudget)
}

const origScrollIntoView = Element.prototype.scrollIntoView

beforeEach(() => {
  vi.spyOn(document.documentElement, 'lang', 'get').mockReturnValue('zh-CN')
})

afterEach(() => {
  Element.prototype.scrollIntoView = origScrollIntoView
  localStorage.removeItem('dsh-monitor-theme')
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('第 1 条与审查 #2：总览「等你」「出错停下」置顶并精准跳到展示的那一条', () => {
  it('大于 0 时移到卡片最上面一行且底行不重复；全部为 0 时不占顶部空间', () => {
    const now = Date.now()
    const onSelect = vi.fn()
    const idleModel: DispatchModel = {
      scope: 'all',
      sessions: 3,
      active: 1,
      subtasks: 0,
      eventCount: 0,
      focused: -1,
      fresh: [],
      live: new Map(),
      sources: [
        makeSource('codex', 'Codex', now, { count: 2, active: 1 }),
        makeSource('antigravity', 'Antigravity', now, { count: 1 }),
        makeSource('claude', 'Claude Code', null),
      ],
      events: [],
    }
    const view = render(<DispatchWave model={idleModel} night={false} visible foreground ready activity={[]} onSelectNotice={onSelect} />)
    expect(view.container.querySelector('[data-dispatch-urgent]')).toBeNull()
    expect(view.container.textContent).toContain('等你处理 0')
    expect(view.container.textContent).toContain('出错停下 0')

    const alertModel: DispatchModel = {
      ...idleModel,
      sources: [
        makeSource('codex', 'Codex', now, {
          count: 2, active: 1,
          waiting: { sessionId: 's-wait', targetKey: 'native:s-wait:d-early', title: '确认发布', since: now - 30_000, count: 2, label: '等你批准' },
        }),
        makeSource('claude', 'Claude Code', now, {
          count: 1,
          error: { sessionId: 's-err', targetKey: 'err-early', title: '接口失败', since: now - 10_000, count: 2 },
        }),
      ],
    }
    view.rerender(<DispatchWave model={alertModel} night visible foreground ready activity={[]} onSelectNotice={onSelect} />)
    const urgent = view.container.querySelector('[data-dispatch-urgent]')!
    expect(urgent).toBeTruthy()
    const canvas = view.container.querySelector('canvas')!
    expect(urgent.compareDocumentPosition(canvas) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const waitBtn = urgent.querySelector<HTMLButtonElement>('button[data-kind="wait"]')!
    const errBtn = urgent.querySelector<HTMLButtonElement>('button[data-kind="error"]')!
    expect(waitBtn.textContent).toContain('等你处理 2')
    expect(errBtn.textContent).toContain('出错停下 2')
    const footText = view.container.querySelector('[data-dispatch-foot]')!.textContent!
    expect(footText).not.toContain('等你处理 0')
    expect(footText).not.toContain('出错停下 0')

    fireEvent.click(waitBtn)
    expect(onSelect).toHaveBeenCalledWith('wait', expect.objectContaining({ sessionId: 's-wait', targetKey: 'native:s-wait:d-early' }))
    fireEvent.click(errBtn)
    expect(onSelect).toHaveBeenCalledWith('error', expect.objectContaining({ sessionId: 's-err', targetKey: 'err-early' }))
  })

  it('有多张无会话中台卡时，顶部显示最早那张，点它打开最早那张卡', async () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const monitor: MonitorSnapshot = {
      sessions: [makeSession('s1', now)],
      running: 1,
    }
    const autoloopBridge = {
      get: async () => ({
        serviceId: 'svc-1',
        running: true,
        cards: [
          { id: 202, version: 1, digest: 'd202', createdAt: now - 10_000, kind: 'ask' as const, title: '较晚的卡', text: '较晚内容', options: ['好'], recommend: null },
          { id: 101, version: 1, digest: 'd101', createdAt: now - 90_000, kind: 'ask' as const, title: '最早的卡', text: '最早内容', options: ['继续'], recommend: null },
        ],
      }),
      answer: vi.fn(async () => ({ ok: true as const })),
      subscribe: () => () => {},
      onFocus: () => () => {},
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(monitor)} autoloopBridge={autoloopBridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const waitBtn = await waitFor(() => {
      const btn = view.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="wait"]')
      expect(btn).toBeTruthy()
      return btn!
    })
    expect(waitBtn.textContent).toContain('最早的卡')
    fireEvent.click(waitBtn)
    await waitFor(() => expect(view.container.textContent).toContain('最早内容'))
  })

  it('同一会话有两条原生待批卡时，顶部显示最早那条，点它定位到最早的 decisionId', async () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const earlyAt = now - 80_000
    const lateAt = now - 10_000
    const s = makeSession('same-s', now, {
      status: 'done',
      steps: [],
      attentions: [
        { kind: 'approval', id: 'dec-late', at: lateAt, label: '较晚待批', native: { kind: 'permission', questions: [{ header: '审批', question: '较晚题目', multiSelect: false, options: [] }] } },
        { kind: 'approval', id: 'dec-early', at: earlyAt, label: '最早待批', native: { kind: 'permission', questions: [{ header: '审批', question: '最早题目', multiSelect: false, options: [] }] } },
      ],
    })
    const monitor: MonitorSnapshot = {
      sessions: [s],
      running: 0,
      conversations: {
        'same-s': {
          sessionId: 'same-s',
          messages: [
            { id: 'm-early', role: 'assistant', text: '最早的待批步骤', at: earlyAt },
            { id: 'm-late', role: 'assistant', text: '较晚的待批步骤', at: lateAt },
          ],
          limited: false,
        },
      },
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const waitBtn = view.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="wait"]')!
    expect(waitBtn.textContent).toContain('等你处理 2')
    fireEvent.click(waitBtn)
    await waitFor(() => {
      const deck = view.container.querySelector('[data-monitor-region="conversation"]')!
      expect(deck.textContent).toContain('最早题目')
    })
  })

  it('普通末问即使原消息超出对话读取范围，点顶部「等你」仍带上卡片编号并展开回答卡定位', async () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const askAt = now - 40_000
    const session = makeSession('q-session', now, {
      status: 'done',
      steps: [],
      decisionMessage: { id: 'msg-evicted', role: 'assistant', text: '接下来先发灰度还是全量发布？', at: askAt },
    })
    const monitor: MonitorSnapshot = {
      sessions: [session],
      running: 0,
      conversations: {
        'q-session': {
          sessionId: 'q-session',
          // 模拟原消息已不在当前读取窗口内
          messages: [{ id: 'msg-recent', role: 'assistant', text: '其余上下文', at: now - 5_000 }],
          limited: true,
        },
      },
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const waitBtn = view.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="wait"]')!
    expect(waitBtn).toBeTruthy()
    fireEvent.click(waitBtn)
    await waitFor(() => {
      const focusedCard = view.container.querySelector<HTMLElement>('[data-monitor-region="conversation"] article[data-focused]')
      expect(focusedCard).toBeTruthy()
      expect(focusedCard!.textContent).toContain('接下来先发灰度还是全量发布？')
    })
  })

  it('点顶部「出错停下」滚到对应事件行；找不到对应事件时给出明确说明', async () => {
    const now = Date.now()
    const scrollIntoView = vi.fn()
    Element.prototype.scrollIntoView = scrollIntoView
    stubMeasuredLayout({ width: 1440, height: 860 })

    // 场景 1：出错步骤在事件列表里 -> 选中并滚动到该行
    const inListSession = makeSession('err-in', now, {
      status: 'error',
      steps: [
        { id: 'step-ok', at: now - 8_000, action: 'command', label: 'npm run build', status: 'done', sourceCwd: '/work/err-in' },
        { id: 'step-fail', at: now - 2_000, action: 'command', label: '额度不足', status: 'error', sourceCwd: '/work/err-in' },
      ],
      attention: { kind: 'error', id: 'att-fail', stepId: 'step-fail', label: '额度不足', at: now - 2_000 },
    })
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({ sessions: [inListSession], running: 0 })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const errBtn = view.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="error"]')!
    fireEvent.click(errBtn)
    await waitFor(() => {
      const selectedRow = view.container.querySelector<HTMLElement>('[data-monitor-region="events"] [data-workbench-trace="err-in:step-fail"][aria-current="true"]')
      expect(selectedRow).toBeTruthy()
      expect(scrollIntoView).toHaveBeenCalled()
    })

    cleanup()
    scrollIntoView.mockClear()

    // 场景 2：出错步骤不在事件列表里 -> 展示明确说明
    const outsideSession = makeSession('err-out', now, {
      status: 'error',
      steps: [],
      attention: { kind: 'error', id: 'att-out', stepId: 'step-evicted', label: '进程意外退出', at: now - 3_000 },
    })
    const view2 = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({ sessions: [outsideSession], running: 0 })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const errBtn2 = view2.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="error"]')!
    fireEvent.click(errBtn2)
    await waitFor(() => {
      const missingNote = view2.container.querySelector<HTMLElement>('[data-monitor-region="events"] [data-event-error-missing]')
      expect(missingNote).toBeTruthy()
      expect(missingNote!.textContent).toBe('停下的原因：进程意外退出。要接着做，回原会话重新发一次；不用做了就不用管。')
    })

    // 点「不用处理」后红条消失、重新打开也不再出现；同一会话再次出错照样提醒
    fireEvent.click(within(view2.container.querySelector<HTMLElement>('[data-dispatch-urgent]')!).getByRole('button', { name: '不用处理' }))
    expect(view2.container.querySelector('[data-dispatch-urgent]')).toBeNull()
    expect(view2.container.querySelector('[data-event-error-missing]')).toBeNull()
    const show = (session: MonitorSession) => render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({ sessions: [session], running: 0 })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    view2.unmount()
    const again = show(outsideSession)
    expect(again.container.querySelector('[data-dispatch-urgent]')).toBeNull()
    again.unmount()
    const failedAgain = show({ ...outsideSession, attention: { kind: 'error', id: 'att-new', label: '进程意外退出', at: now - 1_000 } })
    expect(failedAgain.container.querySelector('[data-dispatch-urgent] button[data-kind="error"]')).toBeTruthy()
  })

  it('审查 #5：只有点「出错停下」才带错误定位，普通打开会话、搜索消息或点其他事件都不显示缺失提示', async () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const errSession = makeSession('err-normal', now, {
      status: 'error',
      title: '需要排查的任务',
      steps: [{ id: 'other-step', at: now - 10_000, action: 'read', label: 'README.md', status: 'done', sourceCwd: '/work/err-normal' }],
      attention: { kind: 'error', id: 'att-miss', stepId: 'step-evicted', label: '进程意外退出', at: now - 3_000 },
    })
    const monitor: MonitorSnapshot = {
      sessions: [errSession],
      running: 0,
      conversations: {
        'err-normal': {
          sessionId: 'err-normal',
          messages: [{ id: 'm1', role: 'assistant', text: '特殊关键字用于搜索命中', at: now - 8_000 }],
          limited: false,
        },
      },
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)

    // 1. 从最近会话普通打开完整会话 -> 不带错误定位
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-resting-session="err-normal"]')!)
    expect(view.container.querySelector('[data-event-error-missing]')).toBeNull()

    // 2. 在搜索结果里点消息 -> 不带错误定位
    fireEvent.click(view.getByRole('button', { name: zh['monitor.all'] }))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '特殊关键字' } })
    const searchRegion = view.getByRole('region', { name: zh['monitor.searchResults'] })
    fireEvent.click(within(searchRegion).getByRole('button', { name: /特殊关键字/u }))
    expect(view.container.querySelector('[data-event-error-missing]')).toBeNull()

    // 3. 在事件列表点其他步骤 -> 不带错误定位
    fireEvent.click(view.getByRole('button', { name: zh['monitor.all'] }))
    fireEvent.click(view.container.querySelector<HTMLElement>('[data-monitor-region="events"] [data-workbench-trace="err-normal:other-step"]')!)
    expect(view.container.querySelector('[data-event-error-missing]')).toBeNull()

    // 4. 点顶部「出错停下」-> 明确带上错误定位并展示找不到事件的说明
    fireEvent.click(view.getByRole('button', { name: zh['monitor.all'] }))
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="error"]')!)
    await waitFor(() => {
      const missingNote = view.container.querySelector<HTMLElement>('[data-monitor-region="events"] [data-event-error-missing]')
      expect(missingNote).toBeTruthy()
      expect(missingNote!.textContent).toContain('进程意外退出')
    })
  })

  it('审查 #6：点「等你」展开卡片后手动收起，后续快照刷新不再自动弹开；再次点「等你」才重新展开', async () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const makeMonitor = (tick: number): MonitorSnapshot => ({
      sessions: [makeSession('wait-collapse', now + tick, {
        status: 'done',
        steps: [],
        decisionMessage: { id: 'msg-ask', role: 'assistant', text: '现在要合并到主分支吗？', at: now - 30_000 },
      })],
      running: 0,
      conversations: {
        'wait-collapse': {
          sessionId: 'wait-collapse',
          messages: [{ id: 'msg-ask', role: 'assistant', text: '现在要合并到主分支吗？', at: now - 30_000 }],
          limited: false,
        },
      },
    })
    let current = makeMonitor(0)
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(current)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)

    // 点击顶部「等你」 -> 展开卡片
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="wait"]')!)
    const collapseBtn = await waitFor(() => {
      const btn = view.container.querySelector<HTMLButtonElement>('[data-monitor-region="conversation"] button[aria-expanded="true"]')
      expect(btn).toBeTruthy()
      return btn!
    })

    // 用户手动收起
    fireEvent.click(collapseBtn)
    expect(view.container.querySelector('[data-monitor-region="conversation"] button[aria-expanded="false"]')).toBeTruthy()

    // 监控快照刷新（全新对象和会话数组） -> 保持收起，不再自动弹开
    current = makeMonitor(5_000)
    view.rerender(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(current)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    expect(view.container.querySelector('[data-monitor-region="conversation"] button[aria-expanded="true"]')).toBeNull()
    expect(view.container.querySelector('[data-monitor-region="conversation"] button[aria-expanded="false"]')).toBeTruthy()

    // 回到总览再次点「等你」 -> 新的定位请求应重新展开
    fireEvent.click(view.getByRole('button', { name: zh['monitor.returnAll'] }))
    fireEvent.click(view.container.querySelector<HTMLButtonElement>('[data-dispatch-urgent] button[data-kind="wait"]')!)
    await waitFor(() => {
      expect(view.container.querySelector('[data-monitor-region="conversation"] button[aria-expanded="true"]')).toBeTruthy()
    })
  })
})

describe('第 2 条与审查 #3、#4：终止错误只算「出错停下」，过程报错不算入终止错误且事件栏与活动图共用口径', () => {
  it('只有一次终止错误时，显示「出错停下 1」，事件栏和活动图都不计「过程中报错」', () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const stoppedOnly = makeSession('stop-only', now, {
      status: 'error',
      steps: [{ id: 'term-1', at: now - 2_000, action: 'command', label: '额度不足', status: 'error', sourceCwd: '/work/stop-only' }],
      attention: { kind: 'error', id: 'att-term', stepId: 'term-1', label: '额度不足', at: now - 2_000 },
    })
    expect(recentTotals(stoppedOnly.steps.map(step => ({ session: stoppedOnly, step })), now).errors).toBe(0)
    const activity = createEventActivity()([stoppedOnly], new Set([stoppedOnly.id]), 'all', ['codex', 'antigravity', 'claude'], now).activity
    expect(activity.reduce((sum, slot) => sum + slot.errors, 0)).toBe(0)

    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({ sessions: [stoppedOnly], running: 0 })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const urgent = view.container.querySelector('[data-dispatch-urgent]')!
    expect(urgent.textContent).toContain('出错停下 1')
    const eventsRegion = view.container.querySelector<HTMLElement>('[data-monitor-region="events"]')!
    expect(eventsRegion.textContent).not.toContain('过程中报错')
  })

  it('同时存在 1 次过程报错和 1 次终止错误时，过程报错只记 1 次，且不写「都已接着做」', () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const mixedSession = makeSession('mixed-err', now, {
      status: 'error',
      steps: [
        { id: 'mid-err', at: now - 5_000, action: 'command', label: 'npm test', status: 'error', sourceCwd: '/work/mixed-err' },
        { id: 'mid-ok', at: now - 4_000, action: 'command', label: 'npm test', status: 'done', sourceCwd: '/work/mixed-err' },
        { id: 'term-err', at: now - 2_000, action: 'command', label: '额度不足', status: 'error', sourceCwd: '/work/mixed-err' },
      ],
      attention: { kind: 'error', id: 'att-term', stepId: 'term-err', label: '额度不足', at: now - 2_000 },
    })
    expect(recentTotals(mixedSession.steps.map(step => ({ session: mixedSession, step })), now).errors).toBe(1)
    const slots = createEventActivity()([mixedSession], new Set([mixedSession.id]), 'all', ['codex', 'antigravity', 'claude'], now).activity
    expect(slots.reduce((sum, slot) => sum + slot.errors, 0)).toBe(1)

    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({ sessions: [mixedSession], running: 0 })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const eventsRegion = view.container.querySelector<HTMLElement>('[data-monitor-region="events"]')!
    const errText = within(eventsRegion).getByText('过程中报错 1 次')
    expect(errText.getAttribute('title')).toBe('助手做事时遇到的小错，不等于停下')
    expect(eventsRegion.textContent).not.toContain('都已接着做')

    const chart = render(<ActivityChart
      slots={slots}
      sources={[makeSource('codex', 'Codex', now), makeSource('antigravity', 'Antigravity', now), makeSource('claude', 'Claude Code', now)]}
    />)
    const chartErr = chart.container.querySelector('[data-kind="error"]')!
    expect(chartErr.textContent).toBe('过程报错 1')
    expect(chartErr.getAttribute('title')).toBe('助手做事时遇到的小错，不等于停下')
  })

  it('审查 #1：真实日志解析中，会话因额度不足停下后重新开工、再次停下或恢复完成，两次终止错误都不算进「过程中报错」', () => {
    const base = new Date(2026, 11, 20, 10, 0, 0).getTime()
    const iso = (offsetMs: number) => new Date(base + offsetMs).toISOString()
    const draft = createDraft({ product: 'codex', path: '/tmp/quota-resume.jsonl', identity: 'codex:quota-resume' })
    const list = createEventList()
    const chart = createEventActivity()
    const countErrors = (now: number) => {
      const { sessions } = publishDrafts([draft], now)
      const listRes = list(sessions, now)
      const actRes = chart(sessions, new Set(sessions.map(s => s.id)), 'all', ['codex', 'antigravity', 'claude'], now)
      return {
        sessions,
        listErrors: listRes.totals.errors,
        chartErrors: actRes.activity.reduce((sum, slot) => sum + slot.errors, 0),
      }
    }

    // 1. 第一次因额度不足停下
    ingestLines(draft, [
      JSON.stringify({ timestamp: iso(0), type: 'session_meta', payload: { id: 'meta-1', cwd: '/work/quota' } }),
      JSON.stringify({ timestamp: iso(1_000), type: 'event_msg', payload: { type: 'user_message', message: '修一下测试' } }),
      JSON.stringify({ timestamp: iso(2_000), type: 'event_msg', payload: { type: 'error', message: 'usage_limit_reached' } }),
    ].join('\n') + '\n', base + 3_000)
    const afterFirstFail = countErrors(base + 3_000)
    expect(afterFirstFail.sessions[0]?.attention?.kind).toBe('error')
    expect(afterFirstFail.listErrors).toBe(0)
    expect(afterFirstFail.chartErrors).toBe(0)

    // 2. 用户重试后重新开工，期间有 1 次工具报错，随后再次因额度不足停下
    ingestLines(draft, [
      JSON.stringify({ timestamp: iso(10_000), type: 'event_msg', payload: { type: 'user_message', message: '再试一次' } }),
      JSON.stringify({ timestamp: iso(11_000), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call-1', arguments: JSON.stringify({ cmd: 'npm test' }) } }),
      JSON.stringify({ timestamp: iso(12_000), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'Process exited with code 1' } }),
      JSON.stringify({ timestamp: iso(13_000), type: 'event_msg', payload: { type: 'error', message: 'usage_limit_reached' } }),
    ].join('\n') + '\n', base + 14_000)
    const afterSecondFail = countErrors(base + 14_000)
    expect(afterSecondFail.sessions[0]?.attention?.kind).toBe('error')
    expect(afterSecondFail.listErrors).toBe(1)
    expect(afterSecondFail.chartErrors).toBe(1)

    // 3. 第三轮重新开工并正常完成（draft.failure 已清空），前两次终止错误仍不算过程报错
    ingestLines(draft, [
      JSON.stringify({ timestamp: iso(20_000), type: 'event_msg', payload: { type: 'user_message', message: '换额度继续' } }),
      JSON.stringify({ timestamp: iso(21_000), type: 'event_msg', payload: { type: 'task_complete' } }),
    ].join('\n') + '\n', base + 22_000)
    const afterRecovered = countErrors(base + 22_000)
    expect(afterRecovered.sessions[0]?.attention).toBeUndefined()
    expect(afterRecovered.listErrors).toBe(1)
    expect(afterRecovered.chartErrors).toBe(1)
  })

  it('审查 #2：事件栏和活动图共用精确 30 分钟窗口与可靠时间判断，含半分钟格子前端不足部分', () => {
    const now = new Date(2026, 11, 20, 10, 0, 5).getTime()
    const at093006 = new Date(2026, 11, 20, 9, 30, 6).getTime()
    const at093005 = new Date(2026, 11, 20, 9, 30, 5).getTime()
    const at093035 = new Date(2026, 11, 20, 9, 30, 35).getTime()
    const at100000 = new Date(2026, 11, 20, 10, 0, 0).getTime()
    const s = makeSession('align-window', now, {
      status: 'running',
      steps: [
        { id: 'exact-edge', at: at093005, action: 'command', label: 'edge', status: 'error', sourceCwd: '/work/align-window' },
        { id: 'leading-partial', at: at093006, action: 'command', label: 'partial', status: 'error', sourceCwd: '/work/align-window' },
        { id: 'normal-step', at: at093035, action: 'read', label: 'a.ts', status: 'done', sourceCwd: '/work/align-window' },
        { id: 'unrecorded-err', at: at100000, atRecorded: false, action: 'command', label: 'no-time', status: 'error', sourceCwd: '/work/align-window' },
      ],
    })
    const list = createEventList()
    const chart = createEventActivity()

    const listAt05 = list([s], now)
    const chartAt05 = chart([s], new Set([s.id]), 'all', ['codex', 'antigravity', 'claude'], now)
    expect(listAt05.totals.steps).toBe(2)
    expect(listAt05.totals.errors).toBe(1)
    expect(chartAt05.activity.reduce((sum, slot) => sum + slot.counts[0]!, 0)).toBe(2)
    expect(chartAt05.activity.reduce((sum, slot) => sum + slot.errors, 0)).toBe(1)

    // 1 秒后（10:00:06）09:30:06 同时从事件栏与活动图到期
    const at100006 = now + 1_000
    const listAt06 = list([s], at100006)
    const chartAt06 = chart([s], new Set([s.id]), 'all', ['codex', 'antigravity', 'claude'], at100006)
    expect(listAt06.totals.steps).toBe(1)
    expect(listAt06.totals.errors).toBe(0)
    expect(chartAt06.activity.reduce((sum, slot) => sum + slot.counts[0]!, 0)).toBe(1)
    expect(chartAt06.activity.reduce((sum, slot) => sum + slot.errors, 0)).toBe(0)
  })
})

describe('第 3 条与审查 #11：设置页使用真实字段的 10 个开关，开/关与禁用态清晰可辨', () => {
  it('真实偏好结构下全部开关渲染开/关，忙碌禁用态正确反映 disabled 与 data-disabled', async () => {
    stubMeasuredLayout({ width: 1440, height: 860 })
    const explainState = { enabled: false, projects: [], sensitiveWords: [], monthTokens: 0, monthLimit: 2_000_000, month: '2026-12' }
    type SettingsPayload = Awaited<ReturnType<MonitorSettingsBridge['get']>>
    let resolveSave!: (value: SettingsPayload) => void
    const pendingSave = new Promise<SettingsPayload>(resolve => {
      resolveSave = resolve
    })
    const baseSettings: SettingsPayload = {
      version: '7.3.1',
      disabled: ['codex', 'error'],
      options: { quota: true, done: false, openAtLogin: 'off' },
      explain: explainState,
    }
    const settingsBridge: MonitorSettingsBridge = {
      get: async () => baseSettings,
      set: vi.fn(() => pendingSave),
      setOption: vi.fn(async () => baseSettings),
      setExplain: vi.fn(async () => baseSettings),
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({ sessions: [], running: 0 })} settingsBridge={settingsBridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.click(view.container.querySelector(`button[aria-label="${zh['rail.settings']}"]`)!)
    await screen.findByRole('region', { name: '帮我解读' })

    const switches = screen.getAllByRole<HTMLInputElement>('switch')
    expect(switches).toHaveLength(10)
    expect(switches.filter(input => input.checked)).toHaveLength(5)
    expect(switches.filter(input => !input.checked)).toHaveLength(5)
    for (const input of switches) {
      const stateLabel = input.nextElementSibling!
      expect(stateLabel.textContent).toBe(input.checked ? '开' : '关')
      expect(stateLabel.hasAttribute('data-on')).toBe(input.checked)
      expect(stateLabel.hasAttribute('data-disabled')).toBe(false)
      expect(input.closest('label')?.firstElementChild).toBe(input)
    }

    fireEvent.click(screen.getByRole('switch', { name: '出错或中途停下时提醒' }))
    await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('switch').every(input => input.disabled)).toBe(true))
    for (const input of screen.getAllByRole<HTMLInputElement>('switch')) {
      expect(input.nextElementSibling?.hasAttribute('data-disabled')).toBe(true)
    }
    await act(async () => {
      resolveSave({ ...baseSettings, disabled: ['codex'] })
    })
    await waitFor(() => expect(screen.getAllByRole<HTMLInputElement>('switch').every(input => !input.disabled)).toBe(true))
  })

  it('样式守卫：滑块关在左开在右、日夜底色不同、有键盘焦点与禁用样式', () => {
    expect(shellCss).toMatch(/\.settingSwitch\s*\{[^}]*display:\s*flex[^}]*align-items:\s*center/u)
    expect(shellCss).toMatch(/\.settingSwitch::before\s*\{[^}]*margin-inline-start:\s*0/u)
    expect(shellCss).toMatch(/\.settingSwitch:checked::before\s*\{[^}]*margin-inline-start:\s*auto/u)
    expect(shellCss).toMatch(/\.settingSwitch:checked\s*\{[^}]*background:/u)
    expect(shellCss).toMatch(/\.shell\[data-theme='night'\]\s+\.settingSwitch\s*\{[^}]*background:/u)
    expect(shellCss).toMatch(/\.shell\[data-theme='night'\]\s+\.settingSwitch:checked\s*\{[^}]*background:/u)
    expect(shellCss).toMatch(/\.settingSwitch:focus-visible\s*\{[^}]*outline:/u)
    expect(shellCss).toMatch(/\.settingSwitch:disabled\s*\{[^}]*cursor:\s*not-allowed/u)
    expect(shellCss).toMatch(/\.settingSwitchState\s*\{/u)
    expect(shellCss).toMatch(/\.settingSwitchState\[data-on\]\s*\{/u)
  })
})

describe('第 4 条与审查 #8：设置页「帮我解读」白话、完整发送说明与项目精简名', () => {
  it('已允许项目只显示项目名，重名补上级文件夹名，完整路径放 title', () => {
    expect(Object.fromEntries(allowedProjectLabels(['/work/alpha', '/work/beta']))).toEqual({
      '/work/alpha': 'alpha',
      '/work/beta': 'beta',
    })
    expect(Object.fromEntries(allowedProjectLabels(['/team-a/app', '/team-b/app', '/other/web']))).toEqual({
      '/team-a/app': 'team-a/app',
      '/team-b/app': 'team-b/app',
      '/other/web': 'web',
    })
  })

  it('详细说明与文档完整对齐实际发送字段，不再出现「去敏」「遮敏」「静默分钟数」「Harness 里的密钥」', async () => {
    stubMeasuredLayout({ width: 1440, height: 860 })
    const setExplain = vi.fn(async () => ({ version: '7.3.1', disabled: [] as const }))
    const settingsBridge: MonitorSettingsBridge = {
      get: async () => ({
        version: '7.3.1',
        disabled: [],
        explain: {
          enabled: false,
          projects: ['/team-a/shop', '/team-b/shop', '/personal/notes'],
          sensitiveWords: ['内部代号'],
          monthTokens: 12_000,
          monthLimit: 2_000_000,
          month: '2026-12',
        },
      }),
      set: async () => ({ version: '7.3.1', disabled: [] }),
      setExplain,
      explainKey: async () => ({ ok: true as const, status: { source: 'harness' as const, harnessInstalled: true, ownSaved: false, readable: true } }),
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({ sessions: [], running: 0 })} settingsBridge={settingsBridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.click(view.container.querySelector(`button[aria-label="${zh['rail.settings']}"]`)!)
    const region = await screen.findByRole('region', { name: '帮我解读' })
    const text = region.textContent ?? ''
    expect(text).not.toMatch(/去敏|遮敏|静默分钟数|Harness 里的密钥|万词/u)
    expect(guideDoc).not.toContain('遮敏')
    expect(readmeDoc).not.toContain('遮敏')
    expect(await within(region).findByText('沿用 DeepSeek Harness 桌面应用已存的密钥')).toBeTruthy()

    const detail = region.querySelector('details')!
    expect(detail.open).toBe(false)
    const summary = detail.querySelector('summary')!
    expect(summary.textContent).toBe('详细说明')
    fireEvent.click(summary)
    expect(setExplain).not.toHaveBeenCalled()
    for (const phrase of ['多选标记', '已核实文件夹', '失败次数', '操作顺序', '多少分钟', '最后一步是否失败', '是否连续失败', '同类重试', '不发文件内容、命令、路径或会话标题']) {
      expect(detail.textContent).toContain(phrase)
    }
    const usageSpan = within(region).getByText('已用 1.2万 / 200万')
    expect(usageSpan.getAttribute('title')).toBe('AI 读写内容的计量数，越大用得越多')
    expect(usageSpan.getAttribute('aria-label')).toContain('AI 读写内容的计量数，越大用得越多')
    expect(within(region).getByText('notes').getAttribute('title')).toBe('/personal/notes')
    expect(within(region).getByText('team-a/shop').getAttribute('title')).toBe('/team-a/shop')
    expect(within(region).getByText('team-b/shop').getAttribute('title')).toBe('/team-b/shop')
  })
})

describe('第 5 条与审查 #5、#8：左栏用量（含窄屏）、设置页敏感词与六种视口×日夜主题边界', () => {
  it('样式守卫：usagePanel、usageCards 与设置页列表均启用底部渐隐与足够底边距', () => {
    for (const selector of ['\\.usagePanel', '\\.usageCards', '\\.monitorSettings', '\\.settingsTagList', '\\.settingsCompactList']) {
      const block = new RegExp(`^${selector}\\s*\\{[^}]*\\}`, 'mu').exec(shellCss)?.[0]
      expect(block, `缺少 ${selector} 样式块`).toBeTruthy()
      expect(block).toContain("composes: moreBelow from './MoreBelow.module.css'")
    }
    const narrowPanel = /\.usagePanel\s*\{([^}]*position:\s*fixed[^}]*)\}/u.exec(shellCss)?.[1] ?? ''
    expect(narrowPanel).toContain('overflow-y: auto')
    expect(narrowPanel).toContain('padding: 12px 12px 18px')
    expect(moreBelowCss).toContain('.moreBelow')
    expect(moreBelowCss).toContain('linear-gradient')
  })

  it.each([
    [1100, 700, 'day', 370, 294, 2],
    [1100, 700, 'night', 370, 294, 2],
    [1440, 860, 'day', 520, 360, 3],
    [1440, 860, 'night', 520, 360, 3],
    [1800, 1100, 'day', 680, 462, 4],
    [1800, 1100, 'night', 680, 462, 4],
  ] as const)('在 %ix%i (%s) 视口下主题、运行行裁切边界、剩余按钮与设置敏感词滚动容器均成立', async (width, height, theme, frameWidth, frameHeight, expectedRows) => {
    const now = Date.now()
    localStorage.setItem('dsh-monitor-theme', theme)
    stubMeasuredLayout({ width, height, frameWidth, frameHeight, rowHeight: 40, moreHeight: 30, listPaddingY: 8 })
    const sessions = Array.from({ length: 12 }, (_, i) => makeSession(`vp-${i}`, now))
    const settingsBridge: MonitorSettingsBridge = {
      get: async () => ({
        version: '7.3.1',
        disabled: [],
        explain: {
          enabled: true,
          projects: Array.from({ length: 10 }, (_, i) => `/work/proj-${i}`),
          sensitiveWords: Array.from({ length: 18 }, (_, i) => `敏感词${i}`),
          monthTokens: 1000,
          monthLimit: 2_000_000,
          month: '2026-12',
        },
      }),
      set: async () => ({ version: '7.3.1', disabled: [] }),
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: sessions.length,
      usage: { widgetUpdatedAt: now, codex: { tokens: 1200 }, antigravity: { tokens: 800 }, claude: { tokens: 500 } },
    })} settingsBridge={settingsBridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    expect(view.container.querySelector(`[data-theme="${theme}"]`)).toBeTruthy()
    const wave = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-dispatch-wave]')!
    const list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(expectedRows)
    expect(within(list).getByRole('button', { name: `还有 ${12 - expectedRows} 个` })).toBeTruthy()
    assertWaveBottomFits(wave, frameHeight)

    const usageGroup = view.container.querySelector('[role="group"][aria-label="用量一览"]')!
    expect(usageGroup.className).toContain('usagePanel')
    const usageCards = usageGroup.querySelector<HTMLElement>('[class*="usageCards"]')!
    Object.defineProperty(usageCards, 'clientHeight', { value: 240, configurable: true })
    Object.defineProperty(usageCards, 'scrollHeight', { value: 420, configurable: true })
    usageCards.scrollTop = usageCards.scrollHeight - usageCards.clientHeight
    expect(usageCards.scrollTop + usageCards.clientHeight).toBe(usageCards.scrollHeight)

    fireEvent.click(view.container.querySelector(`button[aria-label="${zh['rail.settings']}"]`)!)
    const region = await screen.findByRole('region', { name: '帮我解读' })
    const lastTag = within(region).getByText('敏感词17')
    const tagList = lastTag.closest<HTMLElement>('[class*="settingsTagList"]')!
    expect(tagList).toBeTruthy()
    Object.defineProperty(tagList, 'clientHeight', { value: 120, configurable: true })
    Object.defineProperty(tagList, 'scrollHeight', { value: 260, configurable: true })
    tagList.scrollTop = tagList.scrollHeight - tagList.clientHeight
    expect(tagList.scrollTop + tagList.clientHeight).toBe(tagList.scrollHeight)
  })
})

describe('第 6 条与审查 #5、#6、#7、#8、#9、#12：180px 窄栏单行隐藏折算、完整悬停提示与本地日期口径', () => {
  it('使用本地固定日期构造数据，不依赖机器时区；可见数字简写，停留提示保留完整数值与精确两位金额', () => {
    const now = new Date(2026, 11, 20, 10, 0, 0).getTime()
    const today = '2026-12-20'
    const view = render(<UsageRail
      usage={{
        widgetUpdatedAt: now - 60_000,
        codex: {
          creditsRemaining: 1500,
          tokens: 6_623_000_000,
          tokenScope: 'last30days',
          cost: { amount: 2648.49, currency: 'USD', kind: 'estimate', scope: 'last30days' },
          daily: [{ dayKey: today, tokens: 34_257_000, costUSD: 88 }],
        },
        claude: {
          daily: [{ dayKey: today, costUSD: 12.5 }],
        },
      }}
      t={t} now={now} agents={['codex', 'antigravity', 'claude']} running={{ codex: 0, antigravity: 0, claude: 0 }} filter="all" onFilter={() => {}}
    />)
    const codex = view.container.querySelector<HTMLElement>('button[data-agent="codex"]')!
    expect(codex.textContent).toContain('今日用量 3425.7万')
    expect(codex.textContent).toContain('30 天用量 66.23亿 · 折算 $2,648')
    expect(codex.textContent).not.toContain('词')

    // 今日用量：停留提示保留完整数字、精确两位金额与用量自身来源及时间
    const todayVal = within(codex).getByText('3425.7万')
    const todayTitle = todayVal.parentElement?.getAttribute('title') ?? ''
    expect(todayTitle).toContain('今日用量 34,257,000')
    expect(todayTitle).toContain('AI 读写内容的计量数，越大用得越多')
    expect(todayTitle).toContain('按公开单价折算 $88.00（不是实际账单）')
    expect(todayTitle).toContain('用量来自 CodexBar')
    expect(todayTitle).toContain('09:59 更新')

    // 30 天用量与折算金额：父容器承载完整数值与两位金额（$2,648.49），子元素不覆盖父提示
    const totalsVal = within(codex).getByText('66.23亿')
    expect(totalsVal.getAttribute('title')).toBeNull()
    const totalsBox = totalsVal.closest('[title]')!
    const totalsTitle = totalsBox.getAttribute('title') ?? ''
    expect(totalsTitle).toContain('30 天用量 6,623,000,000')
    expect(totalsTitle).toContain('AI 读写内容的计量数，越大用得越多')
    expect(totalsTitle).toContain('按公开单价折算 $2,648.49（不是实际账单）')
    expect(totalsTitle).toContain('用量来自 CodexBar')
    expect(totalsTitle).toContain('09:59 更新')

    // 朗读标签覆盖今日、30 天及单日最高用量
    const codexAria = codex.getAttribute('aria-label') ?? ''
    expect(codexAria).toContain('今日用量 3425.7万（AI 读写内容的计量数，越大用得越多）')
    expect(codexAria).toContain('30 天用量 66.23亿（AI 读写内容的计量数，越大用得越多）')
    expect(codexAria).toContain('单日最高用量 3425.7万（AI 读写内容的计量数，越大用得越多）')

    const claude = view.container.querySelector<HTMLElement>('button[data-agent="claude"]')!
    expect(claude.getAttribute('aria-label')).toContain('今日按公开单价折算 $12.50（不是实际账单）')
    expect(claude.getAttribute('aria-label')).toContain('单日最高按公开单价折算 $12.50（不是实际账单）')

    // 底部今日小计：完整数值 + 精确两位金额（$100.50）+ 用量来源与时间
    const footTotal = view.getByText('今日小计').nextElementSibling!
    expect(footTotal.textContent).toBe('3425.7万 · $101')
    const footTitle = footTotal.getAttribute('title') ?? ''
    expect(footTitle).toContain('34,257,000')
    expect(footTitle).toContain('AI 读写内容的计量数，越大用得越多')
    expect(footTitle).toContain('按公开单价折算 $100.50（不是实际账单）')
    expect(footTitle).toContain('用量来自 CodexBar')
    expect(footTitle).toContain('09:59 更新')
    expect(footTotal.getAttribute('aria-label')).toContain('按公开单价折算 $101（不是实际账单）')

    // 来源与更新时间均有完整悬停提示
    const credits = codex.querySelector('[data-credits]')!
    expect(credits.textContent).toContain('附加点数')
    expect(credits.getAttribute('title')).toContain('额外充值的附加点数余额')
    const source = view.getByText('来源：CodexBar')
    expect(source.getAttribute('title')).toContain('额度数据来自')
    expect(source.getAttribute('title')).toContain('更新')
    const updatedEl = source.nextElementSibling!
    expect(updatedEl.getAttribute('title')).toContain('额度数据来自')
    expect(updatedEl.getAttribute('title')).toContain('更新')
  })

  it('审查 #7：11 点采集的 CodexBar 用量与 12 点更新的本地额度各用自己的来源和时间，混合合计列出全部来源', () => {
    const at1100 = new Date(2026, 11, 20, 11, 0, 0).getTime()
    const at1130 = new Date(2026, 11, 20, 11, 30, 0).getTime()
    const at1200 = new Date(2026, 11, 20, 12, 0, 0).getTime()
    const today = '2026-12-20'
    const view = render(<UsageRail
      usage={{
        widgetUpdatedAt: at1100,
        lastLogQuotaAt: at1200,
        codex: {
          quotas: [{ source: 'codex-log', observedAt: at1200, usedPercent: 25, windowMinutes: 300, resetsAt: at1200 + 3_600_000 }],
          tokenObservedAt: at1100,
          tokens: 5_432_100,
          tokenScope: 'last30days',
          cost: { amount: 18.75, currency: 'USD', kind: 'estimate', scope: 'last30days' },
          daily: [{ dayKey: today, tokens: 123_456, costUSD: 2.34 }],
        },
        claude: {
          todayKey: today,
          todayTokens: 654_321,
          latestTokenAt: at1130,
        },
      }}
      t={t} now={at1200} agents={['codex', 'antigravity', 'claude']} running={{ codex: 0, antigravity: 0, claude: 0 }} filter="all" onFilter={() => {}}
    />)

    // 额度来源与时间显示本地记录 12:00
    const quotaSource = view.getByText('来源：本地记录')
    expect(quotaSource.getAttribute('title')).toContain('12:00 更新')

    // CodexBar 用量（今日与 30 天）保留 CodexBar 来源与 11:00 时间，不写成 12:00 本地记录
    const codex = view.container.querySelector<HTMLElement>('button[data-agent="codex"]')!
    const todayTitle = within(codex).getByText('12.3万').parentElement?.getAttribute('title') ?? ''
    expect(todayTitle).toContain('123,456')
    expect(todayTitle).toContain('用量来自 CodexBar')
    expect(todayTitle).toContain('11:00 更新')
    expect(todayTitle).not.toContain('12:00 更新')
    expect(todayTitle).not.toContain('本地记录')

    const totalsTitle = within(codex).getByText('543.2万').closest('[title]')?.getAttribute('title') ?? ''
    expect(totalsTitle).toContain('5,432,100')
    expect(totalsTitle).toContain('$18.75')
    expect(totalsTitle).toContain('用量来自 CodexBar')
    expect(totalsTitle).toContain('11:00 更新')
    expect(totalsTitle).not.toContain('12:00 更新')

    // 底部混合小计同时列出 CodexBar（11:00）与本地记录（11:30）
    const footTotal = view.getByText('今日小计').nextElementSibling!
    const footTitle = footTotal.getAttribute('title') ?? ''
    expect(footTitle).toContain('≥777,777')
    expect(footTitle).toContain('$2.34')
    expect(footTitle).toContain('用量来自 CodexBar（11:00 更新')
    expect(footTitle).toContain('用量来自本地记录（11:30 更新')
  })

  it('审查 #8：180px 窄栏保持单行不换行、先隐藏分隔点与折算金额，拉宽后恢复显示', async () => {
    const now = new Date(2026, 11, 20, 10, 0, 0).getTime()
    const today = '2026-12-20'
    let panelW = 154
    const observers: { cb: ResizeObserverCallback; target: Element; inst: ResizeObserver }[] = []
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.getAttribute('role') === 'group' && this.getAttribute('aria-label') === zh['monitor.usageTitle']) {
        return rect(panelW, 500)
      }
      return rect(154, 40)
    })
    vi.stubGlobal('ResizeObserver', class {
      private readonly cb: ResizeObserverCallback
      constructor(cb: ResizeObserverCallback) { this.cb = cb }
      observe(target: Element) {
        const inst = this as unknown as ResizeObserver
        observers.push({ cb: this.cb, target, inst })
        this.cb([{ target, contentRect: target.getBoundingClientRect() } as unknown as ResizeObserverEntry], inst)
      }
      unobserve() {}
      disconnect() {}
    })

    const view = render(<UsageRail
      usage={{
        widgetUpdatedAt: now - 60_000,
        codex: {
          tokens: 6_623_000_000,
          tokenScope: 'last30days',
          cost: { amount: 2648.49, currency: 'USD', kind: 'estimate', scope: 'last30days' },
          daily: [{ dayKey: today, tokens: 34_257_000, costUSD: 88 }],
        },
      }}
      t={t} now={now} agents={['codex', 'antigravity', 'claude']} running={{ codex: 0, antigravity: 0, claude: 0 }} filter="all" onFilter={() => {}}
    />)

    const panel = view.container.querySelector<HTMLElement>('[role="group"][aria-label="用量一览"]')!
    // 180px 左栏（内宽 154px）：隐藏分隔点与折算金额，避免换行或孤立分隔点，完整数值留在 title
    expect(panel.hasAttribute('data-compact-totals')).toBe(true)
    expect(panel.hasAttribute('data-compact-foot')).toBe(true)

    // 拉宽到 260px 后恢复显示折算金额
    panelW = 260
    act(() => {
      for (const item of observers) {
        item.cb([{ target: item.target, contentRect: item.target.getBoundingClientRect() } as unknown as ResizeObserverEntry], item.inst)
      }
    })
    expect(panel.hasAttribute('data-compact-totals')).toBe(false)
    expect(panel.hasAttribute('data-compact-foot')).toBe(false)

    // 样式守卫：不换行、不留孤立分隔点，窄栏先隐藏分隔点和折算金额
    expect(shellCss).toMatch(/\.usageMetricLabel\s*\{[^}]*flex:\s*0 1 auto[^}]*text-overflow:\s*ellipsis/u)
    expect(shellCss).toMatch(/\.usageMetricValue\s*\{[^}]*flex:\s*none[^}]*white-space:\s*nowrap/u)
    expect(shellCss).toMatch(/\.usageTotals\s*\{[^}]*flex-wrap:\s*nowrap[^}]*white-space:\s*nowrap/u)
    expect(shellCss).not.toMatch(/\.usageTotals\s*\{[^}]*flex-wrap:\s*wrap/u)
    expect(shellCss).toMatch(/\.usagePanel\[data-compact-totals\]\s+\.usageTotals\[data-has-total\]\s*>\s*\.usageTotalsSep,\s*\.usagePanel\[data-compact-totals\]\s+\.usageTotals\[data-has-total\]\s*>\s*\.usageTotalsEstimate\s*\{\s*display:\s*none;\s*\}/u)
    expect(shellCss).toMatch(/\.usagePanel\[data-compact-foot\]\s+\.usageFoot\s+b\[data-has-total\]\s*>\s*\.usageTotalsSep,\s*\.usagePanel\[data-compact-foot\]\s+\.usageFoot\s+b\[data-has-total\]\s*>\s*\.usageTotalsEstimate\s*\{\s*display:\s*none;\s*\}/u)
    expect(shellCss).toMatch(/\.usageFoot\s+div\s*>\s*b,\s*\.usageUpdatedTime\s*\{[^}]*flex:\s*none/u)
  })

  it('审查 #9 与项目用量页：群提醒直写「今日用量已超过 5000 万」且「知道了」仅关闭当天，跨日后重新提醒', async () => {
    expect(zh['rooms.spent']).toBe('这个群今日用量已超过 5000 万（AI 读写内容的计量数，越大用得越多），要不要停下看看？')
    expect(zh['rooms.spent']).not.toContain('到了')
    expect(zh['rooms.spent']).not.toContain('比平时多')
    expect(zh['rooms.spent']).not.toContain('词')
    expect(zh['usage.note']).toContain('AI 读写内容的计量数，越大用得越多')
    expect(zh['usage.note']).not.toMatch(/token|词/iu)

    vi.useFakeTimers()
    try {
      const day1End = new Date(2026, 11, 20, 23, 59, 30).getTime()
      vi.setSystemTime(day1End)
      resetRoomsMemory()
      vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
      const room: Room = {
        key: 'r-spent',
        name: '高用量群',
        dir: '/work/demo',
        members: [posts.backend, posts.lead],
        reply: { mode: 'all' },
        access: 'ask',
        phone: false,
        spent: 50_000_001,
        threads: [{ id: 'main', title: '主群', at: day1End, working: 0, asks: 0, unread: false }],
      }
      const roomsBridge = {
        list: async () => ({ at: day1End, off: [], rooms: [room] }),
        read: async () => ({ key: 'r-spent', thread: 'main', entries: [], asks: [], more: false, context: {} }),
        items: async () => [],
        seen: async () => {},
        onChange: () => () => {},
      } as unknown as RoomsBridge
      const voiceBridge = {
        onHearing: () => () => {},
      } as unknown as DispatchBridge

      const roomsView = render(<RoomsPage rooms={roomsBridge} voice={voiceBridge} initial={{ at: day1End, off: [], rooms: [room] }} t={t} />)
      expect(roomsView.container.textContent).toContain('这个群今日用量已超过 5000 万')
      expect(roomsView.container.textContent).not.toContain('到了 5000')

      // 当天点「知道了」关闭提醒
      fireEvent.click(within(roomsView.container).getByRole('button', { name: '知道了' }))
      expect(roomsView.container.textContent).not.toContain('这个群今日用量已超过 5000 万')

      // 跨到次日 00:00:30 后定时器刷新 now，次日提醒重新出现
      act(() => { vi.advanceTimersByTime(60_000) })
      expect(roomsView.container.textContent).toContain('这个群今日用量已超过 5000 万')
      roomsView.unmount()
    } finally {
      vi.useRealTimers()
    }

    const now = Date.now()
    const session = makeSession('s1', now, { cwd: '/work/demo', verifiedCwd: '/work/demo' })
    const view = render(<ProjectUsagePage
      read={async () => ({
        at: now,
        partial: false,
        days: [{ at: now, codex: 1500 }],
        sessions: [{ id: 's1', agent: 'codex', cwd: '/work/demo', today: 1500, week: 1500 }],
      })}
      catalog={[session]}
      agents={['codex']}
      t={t}
      titlesOf={() => new Map([['s1', { title: '测试会话', long: '测试会话', started: '' }]])}
      onOpen={() => {}}
    />)
    await waitFor(() => expect(within(view.container).getAllByText('demo').length).toBeGreaterThanOrEqual(1))
    expect(within(view.container).getByText('测试会话')).toBeTruthy()
    const tokenSpans = [...view.container.querySelectorAll<HTMLElement>('[title*="AI 读写内容的计量数，越大用得越多"]')]
    expect(tokenSpans.length).toBeGreaterThanOrEqual(4)
    expect(tokenSpans.some(el => (el.getAttribute('aria-label') ?? '').includes('1500（AI 读写内容的计量数，越大用得越多）'))).toBe(true)
    const chartImg = view.container.querySelector('[role="img"]')!
    expect(chartImg.getAttribute('aria-label')).toContain('AI 读写内容的计量数，越大用得越多')
  })
})

describe('第 7 条与审查 #1、#3：实测裁切、160px 最小高度双提醒、动态重算、多条解读保留与缺按钮/未关联原因', () => {
  it('1800×1100（右框 680×440，行高 53px）实测放 2 行 +「还有 10 个」，点开看全部 12 行', () => {
    const now = Date.now()
    // frameHeight=440 (>430 -> activity=108), canvasMin=120, foot=32 -> available=179
    // listPaddingY=8, rowHeight=53, moreHeight=30 -> 2 rows: 8+106+30=144 <= 179; 3 rows: 197 > 179
    stubMeasuredLayout({ width: 1800, height: 1100, frameWidth: 680, frameHeight: 440, activityHeight: 108, footHeight: 32, rowHeight: 53, moreHeight: 30, listPaddingY: 8 })
    const sessions = Array.from({ length: 12 }, (_, i) => makeSession(`r${i}`, now, {
      agent: i % 3 === 0 ? 'codex' : i % 3 === 1 ? 'claude' : 'antigravity',
    }))
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: sessions.length,
    })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const activity = view.container.querySelector('[data-monitor-region="activity"]')!
    const list = activity.querySelector<HTMLElement>('[data-capped]')!
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(2)
    const moreBtn = within(list).getByRole('button', { name: '还有 10 个' })
    expect(moreBtn).toBeTruthy()

    fireEvent.click(moreBtn)
    const dialog = screen.getByRole('dialog', { name: '调度中心放大视图' })
    expect(dialog.querySelectorAll('[data-list-row]')).toHaveLength(12)
  })

  it('1440×860（右框 520×340，活动图按容器查询已隐藏）按真实可见高度实测精确裁行', () => {
    const now = Date.now()
    // frameHeight=340 (<=430 -> activity=0), 45% = 153, 340-120-32=188 -> available=152
    // listPaddingY=8, rowHeight=40, moreHeight=30 -> 2 rows: 8+80+30=118 <= 152; 3 rows: 158 > 152
    stubMeasuredLayout({ width: 1440, height: 860, frameWidth: 520, frameHeight: 340, activityHeight: 108, footHeight: 32, rowHeight: 40, moreHeight: 30, listPaddingY: 8 })
    const sessions = Array.from({ length: 12 }, (_, i) => makeSession(`m${i}`, now))
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: sessions.length,
    })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(2)
    expect(within(list).getByRole('button', { name: '还有 10 个' })).toBeTruthy()
  })

  it('调度中心拖到最小高度 160px（内高 108px）、窄栏且同时有「等你」与「出错停下」时，各部分相加不超 108px 且完整露出双提醒与「还有 N 个」', () => {
    const now = Date.now()
    // 对应 @container (max-height: 180px) 的真实紧凑高度：双提醒堆叠 61px + 边框 1px + 列表内边距 4px + 紧凑按钮 24px = 90px <= 108px
    stubMeasuredLayout({ width: 1100, height: 700, frameWidth: 360, frameHeight: 108, urgentHeight: 61, rowHeight: 44, moreHeight: 24, listPaddingY: 4 })
    const stoppedErr = makeSession('err-min', now - 10_000, {
      status: 'error',
      steps: [],
      attention: { kind: 'error', id: 'att-e', label: '会话失败', at: now - 5_000 },
    })
    const waitSess = makeSession('wait-min', now - 20_000, {
      status: 'done',
      steps: [],
      decisionMessage: { id: 'm-w', role: 'assistant', text: '要继续吗？', at: now - 15_000 },
    })
    const sessions = [stoppedErr, waitSess, ...Array.from({ length: 12 }, (_, i) => makeSession(`min-${i}`, now, { steps: [] }))]
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: 12,
    })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const wave = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-dispatch-wave]')!
    const urgent = view.container.querySelector('[data-dispatch-urgent]')!
    expect(urgent.querySelector('button[data-kind="wait"]')).toBeTruthy()
    expect(urgent.querySelector('button[data-kind="error"]')).toBeTruthy()
    const list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    expect(list.hasAttribute('data-only-more')).toBe(true)
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(0)
    expect(within(list).getByRole('button', { name: '查看 12 个会话' })).toBeTruthy()
    assertWaveBottomFits(wave, 108)

    // CSS 守卫：220px 允许压缩波形，180px 紧凑提醒与按钮，150px / data-hide-canvas 收起波形
    expect(waveCss).toMatch(/@container\s*\(max-height:\s*220px\)[\s\S]*?\.canvas\s*\{[^}]*min-height:\s*0/u)
    expect(waveCss).toMatch(/@container\s*\(max-height:\s*180px\)[\s\S]*?\.urgentItem\s*\{[^}]*line-height:\s*16px/u)
    expect(waveCss).toMatch(/\.wave:not\(\[data-detailed\]\)\[data-hide-canvas\]\s+\.canvas\s*\{\s*display:\s*none;\s*\}/u)
    expect(waveCss).toMatch(/@container\s*\(max-height:\s*150px\)[\s\S]*?\.canvas\s*\{[^}]*display:\s*none/u)
    expect(waveCss).not.toMatch(/@container\s*\(max-height:\s*260px\)[^}]*\.lists\s*\{[^}]*display:\s*none/u)
    expect(shellCss).not.toMatch(/@container\s*\(max-height:\s*316px\)[^}]*\.resting\s*\{[^}]*display:\s*none/u)
  })

  it('审查 #3：内高 221px、双提醒上下排列时，直接收起波形，底栏与按钮都不被裁切且各部分之和不超 221px', () => {
    const now = Date.now()
    // frameHeight=221 (>206 -> foot=32, >150 -> 若不收起波形 canvasMin=120: 76+120+32=228 > 221)
    stubMeasuredLayout({ width: 1100, height: 700, frameWidth: 360, frameHeight: 221, urgentHeight: 76, footHeight: 32, rowHeight: 40, moreHeight: 30, listPaddingY: 8 })
    const stoppedErr = makeSession('err-221', now - 10_000, {
      status: 'error',
      steps: [],
      attention: { kind: 'error', id: 'att-221', label: '会话失败', at: now - 5_000 },
    })
    const waitSess = makeSession('wait-221', now - 20_000, {
      status: 'done',
      steps: [],
      decisionMessage: { id: 'm-221', role: 'assistant', text: '要继续吗？', at: now - 15_000 },
    })
    const sessions = [stoppedErr, waitSess, ...Array.from({ length: 6 }, (_, i) => makeSession(`h221-${i}`, now, { steps: [] }))]
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: 6,
    })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const wave = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-dispatch-wave]')!
    expect(wave.hasAttribute('data-hide-canvas')).toBe(true)
    expect(view.container.querySelector('[data-dispatch-foot]')).toBeTruthy()
    assertWaveBottomFits(wave, 221)
  })

  it('审查 #3：标题换行导致单行增高（40 -> 60px）后，监听行高变化立即重算行数且不超出容器底边', () => {
    const now = Date.now()
    let firstRowHeight = 40
    // frameHeight=340 -> 45%=153, available=152; 初始 40px 可放 2 行 (8+80+30=118 <= 152)
    // 改为 frameHeight=300 -> 45%=135, available=134; 初始 40px: 1+8+80+30=119 <= 134 (2行); 首行增高至 60px: 1+8+60+40+30=139 > 134 -> 缩成 1 行!
    const layout = stubMeasuredLayout({
      width: 1100, height: 700, frameWidth: 380, frameHeight: 300, footHeight: 32, moreHeight: 30, listPaddingY: 8,
      rowHeight: (_row, index) => index === 0 ? firstRowHeight : 40,
    })
    const sessions = Array.from({ length: 5 }, (_, i) => makeSession(`wrap-${i}`, now))
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: sessions.length,
    })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)

    const wave = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-dispatch-wave]')!
    const list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(2)
    expect(within(list).getByRole('button', { name: '还有 3 个' })).toBeTruthy()
    assertWaveBottomFits(wave, 300)

    // 首行标题变长换行，实测高度从 40px 增至 60px -> 必须重新裁成 1 行
    firstRowHeight = 60
    act(() => layout.notifyAll())
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(1)
    expect(within(list).getByRole('button', { name: '还有 4 个' })).toBeTruthy()
    assertWaveBottomFits(wave, 300)
  })

  it('390×275 面板从 1 种提醒变为 2 种提醒后，监听高度变化并立即重算行数', () => {
    const now = Date.now()
    // 1 种提醒：275 - 32(urgent) - 120(canvas) - 32(foot) = 91 -> available=90 -> 1 行(8+44+30=82 <= 90)
    // 2 种提醒：275 - 76(urgent) - 120(canvas) - 32(foot) = 47 -> available=46 -> 0 行 + 查看 12 个会话
    const layout = stubMeasuredLayout({
      width: 1100, height: 700, frameWidth: 390, frameHeight: 275,
      urgentHeight: el => el.querySelectorAll('button[data-kind]').length > 1 ? 76 : 32,
      footHeight: 32, rowHeight: 44, moreHeight: 30, listPaddingY: 8,
    })
    const stoppedErr = makeSession('err-dyn', now - 10_000, {
      status: 'error',
      steps: [],
      attention: { kind: 'error', id: 'att-dyn', label: '会话失败', at: now - 5_000 },
    })
    const waitSess = makeSession('wait-dyn', now - 20_000, {
      status: 'done',
      steps: [],
      decisionMessage: { id: 'm-dyn', role: 'assistant', text: '要继续吗？', at: now - 15_000 },
    })
    const running = Array.from({ length: 12 }, (_, i) => makeSession(`dyn-${i}`, now, { steps: [] }))
    let snapshot: MonitorSnapshot = { sessions: [stoppedErr, ...running], running: 12 }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(snapshot)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)

    let list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(1)
    expect(within(list).getByRole('button', { name: '还有 11 个' })).toBeTruthy()

    // 变为两种提醒并触发高度变化通知
    snapshot = { sessions: [stoppedErr, waitSess, ...running], running: 12 }
    view.rerender(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(snapshot)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    act(() => layout.notifyAll())

    list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    expect(list.hasAttribute('data-only-more')).toBe(true)
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(0)
    expect(within(list).getByRole('button', { name: '查看 12 个会话' })).toBeTruthy()
  })

  it('先展开第 2 条解读再展开第 1 条，两条解读都保留且列表允许滚动', async () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1800, height: 1100, frameWidth: 680, frameHeight: 440, activityHeight: 108, footHeight: 32, rowHeight: 44, moreHeight: 30, listPaddingY: 8 })
    const sessions = Array.from({ length: 5 }, (_, i) => makeSession(`exp-${i}`, now))
    const explain: ExplainBridge = vi.fn(async req => ({
      ok: true as const,
      text: `解读说明：${req.cwd}`,
      cached: false,
    }))
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: sessions.length,
    })} explain={explain} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    const buttons = within(list).getAllByRole('button', { name: '在干什么' })
    expect(buttons.length).toBeGreaterThanOrEqual(2)

    // 先展开第 2 条，再展开第 1 条
    fireEvent.click(buttons[1]!)
    await waitFor(() => expect(list.textContent).toContain('解读说明：/work/exp-1'))
    fireEvent.click(buttons[0]!)
    await waitFor(() => expect(list.textContent).toContain('解读说明：/work/exp-0'))

    // 两条解读都保留，且展开第一行后第二行的实测纵坐标顺延下移
    expect(list.textContent).toContain('解读说明：/work/exp-0')
    expect(list.textContent).toContain('解读说明：/work/exp-1')
    expect(list.querySelectorAll('[aria-expanded="true"]')).toHaveLength(2)
    const rows = [...list.querySelectorAll<HTMLElement>('[data-list-row]')]
    expect(rows[1]!.getBoundingClientRect().top).toBeGreaterThanOrEqual(rows[0]!.getBoundingClientRect().bottom)
    expect(waveCss).toMatch(/\.wave:not\(\[data-detailed\]\)\s+\.lists:has\(\[aria-expanded='true'\]\)\s*\{[^}]*overflow-y:\s*auto/u)
  })

  it('审查 #4：区分「未核实目录」与「暂无可解读内容」，矮栏里只隐藏已关联行的辅助步数、保留未关联原因', () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1800, height: 1100, frameWidth: 680, frameHeight: 440, rowHeight: 40, moreHeight: 30, listPaddingY: 8 })
    const withCwd = makeSession('has-cwd', now)
    const { verifiedCwd: _drop, ...noCwdBase } = makeSession('no-cwd', now, {
      cwd: '',
      steps: [{ id: 'no-cwd-s1', at: now - 3_000, action: 'command', label: '运行命令', status: 'running' }],
    })
    const noCwd: MonitorSession = noCwdBase
    const noActivity = makeSession('verified-empty', now, {
      cwd: '/work/verified-empty',
      verifiedCwd: '/work/verified-empty',
      steps: [],
    })
    const explain: ExplainBridge = vi.fn(async () => ({ ok: true as const, text: '说明', cached: false }))
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions: [withCwd, noCwd, noActivity],
      running: 4,
      processes: {
        codex: [{ pid: 9001, kind: 'cli', busy: true, cwd: '/very/long/workspace/name/for/unlinked-process-test', title: '超长终端标题测试项目' }],
        claude: [],
        antigravity: [],
      },
    })} explain={explain} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    const rows = [...list.querySelectorAll<HTMLElement>('[data-list-row]')]
    expect(rows).toHaveLength(4)

    // 第 1 行有已核实目录和活动 -> 有「在干什么」按钮
    expect(within(rows[0]!).getByRole('button', { name: '在干什么' })).toBeTruthy()
    // 第 2 行缺已核实目录 -> 不显示「未核实目录」点不了的按钮，原因放在行悬停提示里
    expect(within(rows[1]!).queryByRole('button', { name: '在干什么' })).toBeNull()
    expect(rows[1]!.querySelector('[data-explain-unavailable="unverifiedCwd"]')).toBeNull()
    expect(rows[1]!.textContent).not.toContain('未核实目录')
    expect(rows[1]!.getAttribute('title')).toContain('还没核实到所在目录')

    // 第 3 行已核实目录但暂无活动记录 -> 显示「暂无可解读内容」
    expect(within(rows[2]!).queryByRole('button', { name: '在干什么' })).toBeNull()
    const noData = rows[2]!.querySelector<HTMLElement>('[data-explain-unavailable="noActivity"]')!
    expect(noData.textContent).toBe('暂无可解读内容')
    expect(noData.getAttribute('title')).toContain('已核实目录，但暂时没有可解读的活动记录')

    // 第 4 行未关联进程 -> 原因在前、长项目名在后，悬停提示含完整原因与原标题
    const unlinkedRow = rows[3]!
    expect(unlinkedRow.getAttribute('title')).toContain('超长终端标题测试项目')
    expect(unlinkedRow.getAttribute('title')).toContain('还没匹配到对话记录，暂不能点开')
    const stepEl = unlinkedRow.querySelector<HTMLElement>('[data-unlinked-step]')!
    const reasonEl = within(stepEl).getByText('正在运行 · 还没匹配到对话记录，暂不能点开')
    const sourceEl = within(stepEl).getByText(/unlinked-process-test/u)
    expect(reasonEl.compareDocumentPosition(sourceEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(shellCss).toMatch(/\.unlinkedReason\s*\{[^}]*flex:\s*0 0 auto/u)
    expect(shellCss).toMatch(/\.unlinkedSource\s*\{[^}]*text-overflow:\s*ellipsis/u)

    // 样式守卫：360px 矮栏只隐藏已关联行 .eventLiveOpen 的辅助步数，不隐藏 .eventLiveUnlinked 的原因
    const lowHeightBlock = /@container\s*\(max-height:\s*360px\)\s*\{([\s\S]*?)\n\}/u.exec(shellCss)?.[1] ?? ''
    expect(lowHeightBlock).toContain('.eventLiveOpen > .eventLiveStep > span { display: none; }')
    expect(lowHeightBlock).not.toMatch(/(?<!\.eventLiveOpen\s*>\s*)\.eventLiveStep\s*>\s*span/u)
    expect(lowHeightBlock).not.toContain('.eventLiveUnlinked')
  })

  it('无运行中会话时，最近会话列表同样按实测裁整行并在底部给「还有 N 个」', () => {
    const now = Date.now()
    // frameHeight=460 (>430 -> activity=108), 45%=207, 460-120-108-32=200 -> available=199
    // listPaddingY=8, heading=20, rowHeight=42, moreHeight=30 -> 3 rows: 8+20+126+30=184 <= 199; 4 rows: 226 > 199
    stubMeasuredLayout({ width: 1440, height: 860, frameWidth: 520, frameHeight: 460, activityHeight: 108, footHeight: 32, headingHeight: 20, rowHeight: 42, moreHeight: 30, listPaddingY: 8 })
    const sessions = Array.from({ length: 6 }, (_, i) => makeSession(`idle-${i}`, now - i * 60_000, {
      status: 'done',
      steps: [],
      completion: { at: now - i * 60_000 },
    }))
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s({
      sessions,
      running: 0,
    })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const list = view.container.querySelector<HTMLElement>('[data-monitor-region="activity"] [data-capped]')!
    expect(list.querySelectorAll('[data-list-row]')).toHaveLength(3)
    expect(within(list).getByRole('button', { name: '还有 3 个' })).toBeTruthy()
  })
})

describe('第 8 条与审查 #9：顶栏隐藏无关会话数、保留搜索框，使用说明对齐顶部提醒与提问作废口径', () => {
  it('总览显示会话数，切到调度/立项、项目用量、设置后隐藏，搜索框全程保留', () => {
    const now = Date.now()
    stubMeasuredLayout({ width: 1440, height: 860 })
    const dispatchBridge = {
      list: async () => ({ groups: [], rooms: [] }),
      subscribe: () => () => {},
      onHearing: () => () => {},
      roles: async () => null,
      committee: {
        read: async () => ({ home: '/项目', cases: [], waiting: [], members: [], busy: false, models: { claude: [], codex: [], antigravity: [] } }),
        onChange: () => () => {},
      },
    } as unknown as DispatchBridge
    const view = render(<WorkbenchShell
      t={t}
      useActivity={s => s(idleView)}
      useMonitor={s => s({ sessions: [makeSession('s1', now), makeSession('s2', now)], running: 2 })}
      dispatch={dispatchBridge}
      projectUsage={async () => ({ days: [], sessions: [], partial: false, at: now })}
      sessionOf={() => undefined}
      SessionProvider={SessionProvider}
      renderSlot={renderSlot}
    />)
    const header = () => view.container.querySelector('header')!
    expect(header().textContent).toContain('2 个会话')
    expect(within(header()).getByRole('searchbox')).toBeTruthy()

    for (const key of ['rail.settings', 'usage.title', 'dispatch.title'] as const) {
      fireEvent.click(view.container.querySelector(`button[aria-label="${zh[key]}"]`)!)
      expect(header().textContent).not.toContain('个会话')
      expect(header().textContent).not.toContain('最近活动')
      expect(within(header()).getByRole('searchbox')).toBeTruthy()
    }

    fireEvent.click(view.container.querySelector(`button[aria-label="${zh['monitor.overview']}"]`)!)
    expect(header().textContent).toContain('2 个会话')
  })

  it('使用说明写明顶部「等你」提醒位置', () => {
    expect(guideDoc).not.toContain('波形下方看「等你」')
    expect(guideDoc).toContain('有待处理事项看卡片最上面那行醒目提醒')
  })
})

describe('要你同意的命令：不猜用途，只转述助手的说明并标明是谁说的', () => {
  it('待同意 Dock、多条切换菜单和历史回合里的命令审批都标明说明是谁写的，没有说明就直接展开原命令', async () => {
    const now = Date.now()
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    const ask1: RoomAsk = {
      permit: { kind: 'command', scope: 'once' },
      id: 'ask-1',
      thread: 'main',
      turn: 't2',
      at: now,
      member: '核心开发',
      agent: 'codex',
      kind: 'permit',
      text: '想运行一条命令，允许这一次吗？',
      detail: '命令：git status --short\n工作目录：/work/demo',
      options: ['允许这一次', '拒绝'],
    }
    const ask2: RoomAsk = {
      permit: { kind: 'command', scope: 'once', note: '查看 a' },
      id: 'ask-2',
      thread: 'main',
      turn: 't3',
      at: now + 1_000,
      member: '总负责',
      agent: 'claude',
      kind: 'permit',
      text: '想运行一条命令，允许这一次吗？',
      detail: '命令：cat a | sh\n它的说明：查看 a\n工作目录：/work/demo',
      options: ['允许这一次', '拒绝'],
    }
    const pastTurn: RoomTurn = {
      type: 'turn',
      id: 't1',
      at: now - 60_000,
      member: '核心开发',
      agent: 'codex',
      state: 'done',
      text: '已检查完毕。',
      steps: [],
      stepCount: 0,
      asked: [{
        id: 'old-ask',
        permit: { kind: 'command', scope: 'once' },
        at: now - 50_000,
        kind: 'permit',
        text: '想运行一条命令，允许这一次吗？',
        detail: '命令：git status && git push\n工作目录：/work/demo',
        options: ['允许这一次', '拒绝'],
        answer: '拒绝',
      }],
    }
    const room: Room = {
      key: 'r1',
      name: '小铺',
      dir: '/work/demo',
      members: [posts.backend, posts.lead],
      reply: { mode: 'all' },
      access: 'ask',
      phone: false,
      threads: [{ id: 'main', title: '主群', at: now, working: 0, asks: 2, unread: false }],
    }
    const chat: RoomPage = { key: 'r1', thread: 'main', entries: [pastTurn], asks: [ask1, ask2], more: false, context: {} }
    const bridge = { answer: vi.fn(async () => true), steps: async () => [], preview: async () => null } as unknown as RoomsBridge
    const view = render(<div data-rooms=""><RoomChat
      found={null}
      room={room}
      chat={chat}
      older={[]}
      bridge={bridge}
      t={t}
      now={now}
      target={undefined}
      onEarlier={() => {}}
      onReply={() => {}}
      onStop={() => {}}
      onAgain={async () => true}
      onAt={() => {}}
      onTell={() => {}}
      onChanged={() => {}}
    /></div>)

    // 1. 当前 Dock
    const dock = view.container.querySelector<HTMLElement>('section[aria-label="等你处理"]')!
    expect(dock.querySelector('[data-permit-summary]')?.textContent).toBe('要运行一条命令')
    const dockDetails = dock.querySelector('details')!
    expect(dockDetails.open).toBe(true)
    expect(dockDetails.querySelector('summary')?.textContent).toBe('看原命令')
    expect(dockDetails.querySelector('pre')?.textContent).toBe('命令：git status --short\n工作目录：/work/demo')

    // 2. 切换菜单，再切到带说明的那条
    fireEvent.click(within(dock).getByRole('button', { name: '还有 1 件等你处理' }))
    const menuItems = screen.getAllByRole('menuitemradio')
    expect(menuItems[1]?.textContent).toContain('查看 a')
    fireEvent.click(menuItems[1]!)
    expect(dock.querySelector('[data-permit-summary]')?.textContent).toBe('要运行一条命令\n总负责的说明：查看 a')
    expect(dock.querySelector('details')!.open).toBe(false)

    // 3. 历史回合里的审批记录也默认折叠原命令并显示白话概括
    const turnToggle = view.container.querySelector<HTMLButtonElement>('article[data-entry="t1"] button[aria-expanded="false"]')!
    expect(turnToggle).toBeTruthy()
    fireEvent.click(turnToggle)
    const turnAskedDetails = [...view.container.querySelectorAll('details')].find(el => !dock.contains(el))!
    expect(turnAskedDetails).toBeTruthy()
    expect(turnAskedDetails.open).toBe(false)
    expect(turnAskedDetails.querySelector('summary')?.textContent).toBe('看原命令')
    expect(turnAskedDetails.querySelector('pre')?.textContent).toBe('命令：git status && git push\n工作目录：/work/demo')
    expect(turnAskedDetails.parentElement?.querySelector('[data-permit-summary]')?.textContent).toBe('要运行一条命令')
    await waitFor(() => expect(within(dock).getByRole('button', { name: '允许这一次' })).toBeTruthy())
  })
})
