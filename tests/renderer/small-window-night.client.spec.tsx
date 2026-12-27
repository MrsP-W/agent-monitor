// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AutoloopBridge, AutoloopCard, AutoloopSnapshot } from '../../src/shared/autoloop.ts'
import type { DispatchBridge } from '../../src/shared/dispatch.ts'
import type { RoomsBridge, RoomChat } from '../../src/shared/rooms.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { roomsZh } from '../../src/renderer/workbench/locales/rooms.ts'
import { dispatchModel, erroredSessions } from '../../src/renderer/workbench/dispatch/model.ts'
import { drawWave, waveScene, type WavePalette } from '../../src/renderer/workbench/dispatch/draw.ts'
import { sessionIssues } from '../../src/renderer/workbench/monitor/stuck.ts'
import { awayItems } from '../../src/renderer/workbench/monitor/away.ts'
import { DispatchWave } from '../../src/renderer/workbench/dispatch/DispatchWave.tsx'
import { UsageRail } from '../../src/renderer/workbench/UsageRail.tsx'
import { dispatchSources, type MonitorSettingsBridge } from '../../src/renderer/workbench/MonitorSettings.tsx'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { WorkbenchView } from '../../src/renderer/workbench/activity.ts'
import type { MonitorAgent, MonitorSession, MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { RoomsPage } from '../../src/renderer/workbench/rooms/Rooms.tsx'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu,
  (match, name: string) => params && name in params ? String(params[name]) : match)
const idleView: WorkbenchView = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const SessionProvider = ({ children }: { children: ReactNode }) => <>{children}</>
const renderSlot = () => null
const palette: WavePalette = {
  bg: '#fff', ink: '#111',
  agents: ['#1155cc', '#6633aa', '#cc5511'],
  amber: '#cc7700', amberFill: '#ffb135', amberInk: '#111', red: '#bd2d19',
}
const names: Record<MonitorAgent, string> = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude Code' }
const T0 = new Date(2026, 11, 27, 16, 0, 0).getTime()

function makeSession(id: string, agent: MonitorAgent, more: Partial<MonitorSession> = {}): MonitorSession {
  return {
    id, agent, surface: 'cli', title: `${id} 任务`, cwd: `/work/${id}`, verifiedCwd: `/work/${id}`,
    startedAt: T0 - 600_000, activityAt: T0 - 5_000, lastRecordedAt: T0 - 5_000, status: 'done',
    prompt: '', files: [], steps: [], ...more,
  }
}

function fakeCanvas() {
  const placed: { text: string; x: number; y: number; from: number; to: number; color: string }[] = []
  const strokes: string[] = []
  const measure = (text: string) => [...text].reduce((sum, ch) => sum + (ch.charCodeAt(0) > 255 ? 12 : 7), 0)
  const ctx = {
    font: '', fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
    textAlign: 'left' as CanvasTextAlign, textBaseline: 'alphabetic' as CanvasTextBaseline,
    placed, strokes,
    save() {}, restore() {}, beginPath() {}, closePath() {}, moveTo() {}, lineTo() {}, rect() {}, clip() {}, fill() {},
    setLineDash() {}, setTransform() {}, clearRect() {}, fillRect() {}, strokeRect() {}, drawImage() {},
    stroke() { strokes.push(this.strokeStyle) },
    measureText(text: string) { return { width: measure(text) } },
    fillText(text: string, x = 0, y = 0) {
      const w = measure(text)
      const from = this.textAlign === 'right' ? x - w : x
      placed.push({ text, x, y, from, to: from + w, color: this.fillStyle })
    },
  }
  return ctx
}

function fakeAutoloop(initial: AutoloopSnapshot) {
  let state = initial
  const listeners = new Set<(next: AutoloopSnapshot) => void>()
  const bridge: AutoloopBridge = {
    get: async () => state,
    answer: async () => ({ ok: true }),
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn) } },
    onFocus: () => () => {},
  }
  return { bridge, push(next: AutoloopSnapshot) { state = next; for (const fn of listeners) fn(next) } }
}

beforeEach(() => { vi.useFakeTimers({ now: T0, toFake: ['Date'] }) })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); localStorage.clear() })

describe('小窗口与夜间界面行为守卫', () => {
  it('条 5：关掉的助手不出现在调度中心波形里，余下助手仍保持各自原色', async () => {
    const settings: MonitorSettingsBridge = {
      get: async () => ({ version: '7.4.0', disabled: ['codex'] }),
      set: async () => ({ version: '7.4.0', disabled: ['codex'] }),
    }
    const sCodex = makeSession('c1', 'codex', { status: 'running' })
    const sAg = makeSession('a1', 'antigravity', { status: 'running' })
    const sClaude = makeSession('k1', 'claude', { status: 'running' })
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)}
      useMonitor={s => s({ running: 3, sessions: [sCodex, sAg, sClaude] })}
      settingsBridge={settings} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    await waitFor(() => {
      const data = JSON.parse(view.container.querySelector<HTMLElement>('[data-dispatch-wave]')!.dataset.dispatch!)
      expect(data.sources).toHaveLength(2)
    })
    // 画布按助手映射取色，关掉 Codex 后 Antigravity 与 Claude Code 仍分别用索引 1、2 的颜色。
    const ctx = fakeCanvas()
    const built = dispatchModel({
      order: ['antigravity', 'claude'], names, catalog: [sAg, sClaude], sessions: [sAg, sClaude],
      running: { antigravity: 1, claude: 1 }, active: 2, errored: [], waiting: [], events: [], eventCount: 0,
    })
    drawWave(ctx as unknown as CanvasRenderingContext2D, { width: 600, height: 220, now: T0, epoch: T0 - 5_000, still: true, palette, model: built, spikes: [] })
    expect(ctx.strokes).not.toContain(palette.agents[0])
    expect(ctx.strokes).toContain(palette.agents[1])
    expect(ctx.strokes).toContain(palette.agents[2])
  })

  it('条 5 & 9：全关助手时左栏写「助手都关着」且能点去设置，独立赠送额度卡仍显示，不显示今日合计', () => {
    const onOpenSettings = vi.fn()
    const today = '2026-12-27'
    const view = render(<UsageRail usage={{
      codex: { daily: [{ dayKey: today, tokens: 1000, costUSD: 1 }] },
      apiCredits: [{ provider: 'openai', state: 'ok', leftUSD: 12, grantUSD: 20 }],
    }}
      t={t} now={T0} agents={[]} running={{}} filter="all" onFilter={() => {}} onOpenSettings={onOpenSettings} />)
    const panel = within(view.getByRole('group', { name: zh['monitor.usageTitle'] }))
    expect(panel.getByText('助手都关着')).toBeTruthy()
    expect(panel.queryByText('今日合计')).toBeNull()
    expect(panel.queryByText('今日小计')).toBeNull()
    expect(panel.getByRole('group', { name: zh['monitor.apiCreditsTitle'] })).toBeTruthy()
    expect(panel.getByText(zh['monitor.apiCredit.openai'])).toBeTruthy()
    fireEvent.click(panel.getByRole('button', { name: '去设置' }))
    expect(onOpenSettings).toHaveBeenCalledTimes(1)
  })

  it('条 6：窄波形图名字和右侧标签不相撞，放不下完整标签时只留数字；首道「待命」不被顶边切掉', () => {
    const ag = makeSession('a1', 'antigravity', { title: '一个很长的 Antigravity 任务标题' })
    const ag2 = makeSession('a2', 'antigravity', { title: '第二个 Antigravity 任务' })
    const codex = makeSession('c1', 'codex', { status: 'running' })
    const built = dispatchModel({
      order: dispatchSources, names, catalog: [codex, ag, ag2], sessions: [codex, ag, ag2],
      running: { codex: 1, antigravity: 0, claude: 0 }, active: 1, errored: [],
      waiting: [
        { session: ag, at: T0 - 90_000, label: '等你选择' },
        { session: ag2, at: T0 - 30_000, label: '等你批准' },
      ],
      events: [], eventCount: 0,
    })
    for (const width of [240, 210, 180, 150]) {
      const ctx = fakeCanvas()
      const scene = waveScene(ctx as unknown as CanvasRenderingContext2D, { width, height: 220, now: T0, epoch: T0 - 5_000, still: true, palette, model: built, spikes: [] })
      drawWave(ctx as unknown as CanvasRenderingContext2D, { width, height: 220, now: T0, epoch: T0 - 5_000, still: true, palette, model: built, spikes: [] })
      const agRow = scene.rows[1]!
      const nameItem = ctx.placed.find(item => item.text === 'Antigravity · 0')!
      expect(nameItem, `宽度 ${width} 应保留名字`).toBeTruthy()
      if (agRow.waitText) {
        const waitItem = ctx.placed.find(item => item.text === agRow.waitText)!
        expect(waitItem.from - 4, `宽度 ${width} 标签不应压住名字`).toBeGreaterThanOrEqual(nameItem.to + 4)
      }
    }
    // 空间只够放数字时自动降级为纯数字「2」，绝不退回「等你 2」。
    const tightCtx = fakeCanvas()
    const tight = waveScene(tightCtx as unknown as CanvasRenderingContext2D, { width: 200, height: 220, now: T0, epoch: T0 - 5_000, still: true, palette, model: built, spikes: [] })
    expect(tight.rows[1]!.waitText).toBe('2')
    expect(tight.rows[1]!.waitText).not.toContain('等你 2')

    // 窄画布 271×120 仅有出错时：先保「出错 1」，「待命」不能与出错标注叠在一起。
    const onlyErrorModel = dispatchModel({
      order: dispatchSources, names, catalog: [codex, ag], sessions: [codex, ag],
      running: { codex: 1, antigravity: 0, claude: 0 }, active: 1,
      errored: [{ session: ag, since: T0 - 15_000 }], waiting: [], events: [], eventCount: 0,
    })
    const errCtx = fakeCanvas()
    const errScene = waveScene(errCtx as unknown as CanvasRenderingContext2D, { width: 271, height: 120, now: T0, epoch: T0 - 5_000, still: true, palette, model: onlyErrorModel, spikes: [] })
    drawWave(errCtx as unknown as CanvasRenderingContext2D, { width: 271, height: 120, now: T0, epoch: T0 - 5_000, still: true, palette, model: onlyErrorModel, spikes: [] })
    expect(errScene.rows[1]!.errorText).toBe('出错 1')
    const errItem = errCtx.placed.find(item => item.text === '出错 1')!
    expect(errItem).toBeTruthy()
    for (const idle of errCtx.placed.filter(item => item.text.startsWith('待命'))) {
      const sameRow = Math.abs(idle.y - errItem.y) < 16
      const horizontalOverlap = idle.from < errItem.to + 4 && errItem.from < idle.to + 4
      expect(sameRow && horizontalOverlap, '窄画布下待命不应压住出错标注').toBe(false)
    }

    // 窄画布下未关联的自动化中台标注按宽度逐级缩短，绝不越出画布右边界。
    const unlinkedModel = dispatchModel({
      order: dispatchSources, names, catalog: [codex], sessions: [codex],
      running: { codex: 1, antigravity: 0, claude: 0 }, active: 1, errored: [],
      waiting: [{ at: T0 - 120_000, label: '等你回答：一个非常非常长的跨会话中台确认标题', title: '中台确认' }],
      unlinked: true, events: [], eventCount: 0,
    })
    for (const width of [340, 260, 180]) {
      const uCtx = fakeCanvas()
      const uScene = waveScene(uCtx as unknown as CanvasRenderingContext2D, { width, height: 220, now: T0, epoch: T0 - 5_000, still: true, palette, model: unlinkedModel, spikes: [] })
      drawWave(uCtx as unknown as CanvasRenderingContext2D, { width, height: 220, now: T0, epoch: T0 - 5_000, still: true, palette, model: unlinkedModel, spikes: [] })
      if (uScene.unlinkedText) {
        const tag = uCtx.placed.find(item => item.text === uScene.unlinkedText)!
        expect(tag, `宽度 ${width} 应画出缩短后的中台标注`).toBeTruthy()
        expect(tag.to + 4, `宽度 ${width} 中台标注不应越出画布右边界`).toBeLessThanOrEqual(width - 4)
      }
    }

    // 首道处于 quiet（Codex 闲着，Claude 在跑）时，「待命」基线不越过顶边。
    const quietTop = dispatchModel({
      order: dispatchSources, names, catalog: [makeSession('k1', 'claude', { status: 'running' })],
      sessions: [makeSession('k1', 'claude', { status: 'running' })],
      running: { codex: 0, antigravity: 0, claude: 1 }, active: 1, errored: [], waiting: [], events: [], eventCount: 0,
    })
    const topCtx = fakeCanvas()
    const topScene = waveScene(topCtx as unknown as CanvasRenderingContext2D, { width: 280, height: 180, now: T0, epoch: T0 - 5_000, still: true, palette, model: quietTop, spikes: [] })
    drawWave(topCtx as unknown as CanvasRenderingContext2D, { width: 280, height: 180, now: T0, epoch: T0 - 5_000, still: true, palette, model: quietTop, spikes: [] })
    const idleLabel = topCtx.placed.find(item => item.text.startsWith('待命'))!
    expect(idleLabel).toBeTruthy()
    expect(idleLabel.y).toBeGreaterThanOrEqual(topScene.layout.top + 13)
  })

  it('条 7：同一件等你的事全页统一叫「等你处理」，三处默认排第一均为等得最久那一件', async () => {
    const earliestAt = T0 - 600_000
    const laterAt = T0 - 60_000
    const earlySession = makeSession('s-early', 'codex', {
      title: '最早等你批准的任务',
      attentions: [{ id: 'approval:early', kind: 'approval', at: earliestAt, native: { kind: 'permission', questions: [{ question: '最早那道授权题', header: '', multiSelect: false, options: [] }] } }],
    })
    const lateCard: AutoloopCard = {
      id: 201, kind: 'ask', version: 1, digest: 'd'.repeat(64), createdAt: laterAt,
      title: '较晚来的中台提问', text: '选哪一个？', options: ['甲', '乙'], recommend: null,
    }
    const hub = fakeAutoloop({ running: true, serviceId: 'svc', cards: [lateCard] })
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)}
      useMonitor={s => s({ running: 0, sessions: [earlySession] })}
      autoloopBridge={hub.bridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    await waitFor(() => expect(view.container.querySelector('[data-attention-menu] > summary')?.textContent).toBe('等你处理 · 2'))
    // 左栏、顶栏、调度中心都使用「等你处理」
    expect(within(view.getByRole('navigation')).getByRole('button', { name: '等你处理 · 2' })).toBeTruthy()
    const urgentWait = view.container.querySelector('[data-dispatch-urgent] button[data-kind="wait"]')!
    expect(urgentWait.textContent).toContain('等你处理 2')
    expect(urgentWait.textContent).toContain('最早等你批准的任务')
    // 对话区顶部折叠条排第一的也是最早的 Codex 原生授权
    const deckFold = view.container.querySelector('[data-monitor-region="stuck"] > button')!
    expect(deckFold.textContent).toContain('Codex')
    expect(deckFold.textContent).toContain('最早那道授权题')
    // 顶栏「等你处理」菜单第一项同样是最早的那个会话
    const menu = view.container.querySelector('[data-attention-menu]')!
    fireEvent.click(menu.querySelector('summary')!)
    const firstMenuBtn = within(menu as HTMLElement).getAllByRole('button')[0]!
    expect(firstMenuBtn.textContent).toContain('最早等你批准的任务')

    // 反过来：如果中台提问更早，三处排第一的全部换成中台提问。
    hub.push({ running: true, serviceId: 'svc', cards: [{ ...lateCard, createdAt: earliestAt - 300_000 }] })
    await waitFor(() => expect(view.container.querySelector('[data-dispatch-urgent] button[data-kind="wait"]')!.textContent).toContain('较晚来的中台提问'))
    const deckFoldAfter = view.container.querySelector<HTMLButtonElement>('[data-monitor-region="stuck"] > button')!
    expect(deckFoldAfter.textContent).toContain('自动化中台')
    expect(deckFoldAfter.textContent).not.toContain('最早那道授权题')
    fireEvent.click(deckFoldAfter)
    expect(view.container.querySelectorAll('[data-monitor-region="stuck"] article')[0]!.textContent).toContain('选哪一个？')
    expect(within(view.container.querySelector('[data-attention-menu]') as HTMLElement).getAllByRole('button')[0]!.textContent).toContain('较晚来的中台提问')
  })

  it('条 8：多个未匹配进程直接写总运行数，不出现「0 +3」「+3 未关联」，未匹配数放悬停提示', () => {
    const built = dispatchModel({
      order: dispatchSources, names, catalog: [], sessions: [],
      running: { codex: 3, antigravity: 0, claude: 0 }, loose: { codex: 3 }, active: 3,
      errored: [], waiting: [], events: [], eventCount: 0,
    })
    const view = render(<DispatchWave model={built} night={false} visible foreground ready activity={[]} />)
    const sources = view.container.querySelector<HTMLElement>('[data-dispatch-sources]')!
    expect(sources.textContent).toBe('运行中 3')
    expect(sources.textContent).not.toMatch(/\+3|未关联/u)
    expect(sources.getAttribute('title')).toContain('其中 3 个没对上对话记录')
    expect(view.container.querySelector('canvas')!.getAttribute('aria-label')).toContain('运行中 3（其中 3 个没对上对话记录）')
  })

  it('条 10：左栏底部来源行带换行标记，重置文案后缀包在不可拆行元素中', () => {
    const view = render(<UsageRail usage={{
      widgetUpdatedAt: T0 - 60_000,
      codex: { quotas: [{ source: 'codexbar', observedAt: T0, usedPercent: 40, windowMinutes: 300, resetsAt: T0 + 3 * 3600_000 }] },
    }} t={t} now={T0} agents={dispatchSources} running={{ codex: 0, antigravity: 0, claude: 0 }} filter="all" onFilter={() => {}} />)
    const sourceRow = view.container.querySelector('[data-usage-source-row]')!
    expect(sourceRow).toBeTruthy()
    expect(sourceRow.textContent).toContain('来源：CodexBar')
    const resetSpan = [...view.container.querySelectorAll('span')].find(el => el.textContent === '后重置')
    expect(resetSpan).toBeTruthy()
  })

  it('条 11：设置页检查正常时不同时写「尚无成功检查」，全量界面文案统一用「」无弯引号', async () => {
    const settings: MonitorSettingsBridge = {
      get: async () => ({ version: '7.4.0', disabled: [] }),
      set: async () => ({ version: '7.4.0', disabled: [] }),
    }
    const monitor: MonitorSnapshot = {
      running: 0, sessions: [],
      health: {
        codex: { status: 'ok', lastCheckedAt: T0 },
        claude: { status: 'error', lastCheckedAt: T0, detail: '读不到目录' },
        antigravity: { status: 'ok', lastCheckedAt: T0, lastSuccessAt: T0 },
      },
    }
    const view = render(<WorkbenchShell t={t} useActivity={s => s(idleView)} useMonitor={s => s(monitor)}
      settingsBridge={settings} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.click(within(view.getByRole('navigation')).getByRole('button', { name: zh['rail.settings'] }))
    const codexRow = await waitFor(() => view.getByRole('switch', { name: '显示 Codex' }).closest('label')!)
    expect(codexRow.textContent).toContain('检查正常')
    expect(codexRow.textContent).not.toContain('尚无成功检查')
    const claudeRow = view.getByRole('switch', { name: '显示 Claude Code' }).closest('label')!
    expect(claudeRow.textContent).toContain('尚无成功检查')

    for (const [key, value] of [...Object.entries(zh), ...Object.entries(roomsZh)]) {
      expect(value, `文案 ${key} 不应含中文弯引号`).not.toMatch(/[“”]/u)
    }
  })

  it('条 12：群清单收起按钮显示别的群等你处理的件数，切群后同步更新', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    vi.stubGlobal('CSS', { escape: (text: string) => text })
    Element.prototype.scrollIntoView = () => {}
    const lead = { name: '总负责', kind: 'lead' as const, agent: 'claude' as const, duty: '拆事情' }
    const roomsBridge = {
      list: async () => ({
        at: 1, off: [],
        rooms: [
          { key: 'a', name: '甲群', dir: '/a', members: [lead], reply: { mode: 'all' }, access: 'ask', phone: false, threads: [{ id: 'main', title: '主群', at: 2, working: 0, asks: 1, unread: false }] },
          { key: 'b', name: '乙群', dir: '/b', members: [lead], reply: { mode: 'all' }, access: 'ask', phone: false, threads: [{ id: 'main', title: '主群', at: 1, working: 0, asks: 3, unread: false }] },
        ],
      }),
      read: async (key: string, thread: string): Promise<RoomChat> => ({ key, thread, entries: [], asks: [], more: false, context: {} }),
      send: async () => ({ state: 'done' }), remove: async () => true, steps: async () => [], find: async () => [],
      seen: async () => {}, items: async () => [], preview: async () => null, models: async () => ({ claude: [], codex: [], antigravity: [] }),
      onChange: () => () => {},
    } as unknown as RoomsBridge
    const voice = { onHearing: () => () => {} } as unknown as DispatchBridge
    const view = render(<RoomsPage rooms={roomsBridge} voice={voice} t={t} />)
    await waitFor(() => expect(view.container.querySelector('[data-list]')).toBeTruthy())
    const listBtn = () => view.container.querySelector<HTMLButtonElement>('button[data-list]')!
    // 当前在甲群（1 件），别的群（乙群）有 3 件。
    expect(listBtn().querySelector('em')?.textContent).toBe('3')
    expect(listBtn().getAttribute('aria-label')).toBe('打开群清单，别的群有 3 件等你处理')
    // 切到乙群后，别的群（甲群）变成 1 件。
    await act(async () => { fireEvent.click(view.getByRole('button', { name: /乙群/u })) })
    await waitFor(() => expect(listBtn().querySelector('em')?.textContent).toBe('1'))
    expect(listBtn().getAttribute('aria-label')).toBe('打开群清单，别的群有 1 件等你处理')
  })

  it('第二轮条 1 & 2 & 12：等待与出错分类型计数，点左栏真正展开等得最久的那一件，回合末提问与中台通知不漏', async () => {
    const earliestAt = T0 - 600_000
    const laterAt = T0 - 60_000
    // 1) 仅有出错时：事件菜单只写「出错 · 1」，不写「等你处理」，左栏不显示「等你处理」按钮。
    const errOnly = makeSession('err-only', 'codex', {
      title: '构建失败', status: 'error',
      attentions: [{ id: 'failure:e1', kind: 'error', at: laterAt, label: '额度不足' }],
    })
    const errView = render(<WorkbenchShell t={t} useActivity={s => s(idleView)}
      useMonitor={s => s({ running: 0, sessions: [errOnly] })}
      sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const errSummary = errView.container.querySelector('[data-attention-menu] > summary')!.textContent
    expect(errSummary).toBe('出错 · 1')
    expect(errSummary).not.toContain('等你处理')
    expect(within(errView.getByRole('navigation')).queryByRole('button', { name: /等你处理/u })).toBeNull()
    errView.unmount()

    // 2) 仅有回合末提问时：左栏也有「等你处理 · 1」入口，点击后直接展开该卡片。
    const qSession = makeSession('q-only', 'claude', {
      title: '末尾提问会话',
      decisionMessage: { id: 'm1', role: 'assistant', text: '要继续执行吗？', at: laterAt },
    })
    const qView = render(<WorkbenchShell t={t} useActivity={s => s(idleView)}
      useMonitor={s => s({ running: 0, sessions: [qSession], conversations: { [qSession.id]: { sessionId: qSession.id, limited: false, messages: [qSession.decisionMessage!] } } })}
      sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const railQuestionBtn = within(qView.getByRole('navigation')).getByRole('button', { name: '等你处理 · 1' })
    fireEvent.click(railQuestionBtn)
    const expanded = qView.container.querySelector('[data-monitor-region="stuck"] > button[aria-expanded="true"]')
    expect(expanded).toBeTruthy()
    expect(qView.container.querySelector('[data-monitor-region="stuck"] article')?.textContent).toContain('要继续执行吗？')
    qView.unmount()

    // 3) 混合等待（原生卡 + 中台提问 + 中台通知）与出错：点击左栏按钮打开的是等得最久那一件。
    const earlyNative = makeSession('native-early', 'codex', {
      title: '最早的原生授权',
      attentions: [{ id: 'approval:early', kind: 'approval', at: earliestAt, native: { kind: 'permission', questions: [{ question: '最早那道授权题', header: '', multiSelect: false, options: [] }] } }],
    })
    const lateAsk: AutoloopCard = {
      id: 301, kind: 'ask', version: 1, digest: 'a'.repeat(64), createdAt: laterAt,
      title: '较晚中台提问', text: '中台正文', options: ['好', '算了'], recommend: null,
    }
    const noticeCard: AutoloopCard = {
      id: 302, kind: 'notice', version: 1, digest: 'b'.repeat(64), createdAt: laterAt + 5_000,
      title: '中台待确认通知', text: '请知悉', options: ['知道了'], recommend: null,
    }
    const hub = fakeAutoloop({ running: true, serviceId: 'svc', cards: [lateAsk, noticeCard] })
    const mixView = render(<WorkbenchShell t={t} useActivity={s => s(idleView)}
      useMonitor={s => s({ running: 0, sessions: [earlyNative, errOnly] })}
      autoloopBridge={hub.bridge} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    await waitFor(() => expect(mixView.container.querySelector('[data-attention-menu] > summary')?.textContent).toBe('等你处理 · 3 · 出错 1'))
    const mixNav = within(mixView.getByRole('navigation'))
    fireEvent.click(mixNav.getByRole('button', { name: '等你处理 · 3' }))
    expect(mixView.container.querySelector('[data-monitor-region="stuck"] > button[aria-expanded="true"]')).toBeTruthy()
    expect(mixView.container.querySelectorAll('[data-monitor-region="stuck"] article')[0]?.textContent).toContain('最早那道授权题')
    // 中台通知也在事件菜单和卡组里，不漏。
    const mixMenu = mixView.container.querySelector('[data-attention-menu]')!
    fireEvent.click(mixMenu.querySelector('summary')!)
    expect(mixMenu.textContent).toContain('中台待确认通知')

    // 反过来把中台提问改成更早：再点左栏按钮，真正聚焦并展开的是中台提问卡（301）。
    hub.push({ running: true, serviceId: 'svc', cards: [{ ...lateAsk, createdAt: earliestAt - 120_000 }, noticeCard] })
    await waitFor(() => expect(mixView.container.querySelector('[data-dispatch-urgent] button[data-kind="wait"]')?.textContent).toContain('较晚中台提问'))
    fireEvent.click(mixNav.getByRole('button', { name: '等你处理 · 3' }))
    expect(mixView.container.querySelector('[data-monitor-region="stuck"] [data-autoloop-card="301"][data-focused]')).toBeTruthy()
  })

  it('第二轮条 10：出错仍按最新一条归并和显示，离开汇总与调度中心取同一条最新错误', () => {
    const s1 = makeSession('s1', 'codex', {
      title: '先登录再爆额度', status: 'error',
      attentions: [
        { id: 'err-login', kind: 'error', at: T0 - 120_000, label: '需要登录' },
        { id: 'err-quota', kind: 'error', at: T0 - 10_000, label: '额度不足' },
      ],
    })
    const s2 = makeSession('s2', 'claude', {
      title: '较早出错的会话', status: 'error',
      attentions: [{ id: 'err-timeout', kind: 'error', at: T0 - 60_000, label: '会话超时' }],
    })
    const issues = sessionIssues([s1, s2], [], [], T0)
    expect(issues.map(item => item.issue.id)).toEqual(['err-quota', 'err-timeout', 'err-login'])
    const errored = erroredSessions(issues, new Set())
    expect(errored.map(item => [item.session.id, item.since])).toEqual([['s1', T0 - 10_000], ['s2', T0 - 60_000]])
    const built = dispatchModel({
      order: dispatchSources, names, catalog: [s1, s2], sessions: [s1, s2],
      running: { codex: 0, antigravity: 0, claude: 0 }, active: 0,
      errored, waiting: [], events: [], eventCount: 0,
    })
    const codexError = built.sources.find(source => source.agent === 'codex')?.error
    expect(codexError?.sessionId).toBe('s1')
    expect(codexError?.since).toBe(T0 - 10_000)
    expect(built.sources.find(source => source.agent === 'claude')?.error?.sessionId).toBe('s2')
    const away = awayItems([{ from: T0 - 300_000, to: T0 }], [s1, s2], [], issues, new Map(), undefined, T0)
    expect(away.map(item => [item.state, item.session?.id, item.at])).toEqual([
      ['error', 's1', T0 - 10_000],
      ['error', 's2', T0 - 60_000],
    ])
  })
})
