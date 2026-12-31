import fs from 'node:fs/promises'
import { appendFileSync } from 'node:fs'
import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MONITOR_READ_MAX, type MonitorBridge, type MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { validUsageAlerts } from '../../src/main/usage-alerts.ts'
import { waitingQuestion } from '../../src/renderer/workbench/monitor/autoloop-messages.ts'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'
import { standaloneFixture, writeWidgetQuota } from './monitor-standalone-fixture.ts'
import { nextStep, nextStepResult } from '../fixtures/claude-next-step.ts'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
type MenuItem = { label?: string; enabled?: boolean; click?(): void }
type TestTray = { menu?: MenuItem[]; title: string; handlers: Record<string, () => void> }
const mock = vi.hoisted(() => ({ instances: [] as TestTray[], notifications: [] as { title: string }[], noticeClicks: [] as (() => void)[] }))
vi.mock('electron', () => ({
  nativeImage: { createFromPath: () => ({ resize: () => ({ setTemplateImage() {} }) }) },
  screen: { getAllDisplays: () => [] },
  Menu: { buildFromTemplate: (items: unknown) => items },
  Tray: class { title = ''; handlers: Record<string, () => void> = {}; menu?: MenuItem[]; constructor() { mock.instances.push(this) } on(name: string, cb: () => void) { this.handlers[name] = cb } getBounds() { return { x: 0, y: 0, width: 18, height: 18 } } setTitle(value: string) { this.title = value } setToolTip() {} setContextMenu(value: MenuItem[]) { this.menu = value } popUpContextMenu(items: MenuItem[]) { this.menu = items } destroy() {} },
  Notification: class {
    static isSupported() { return true }
    constructor(public options: { title: string }) { mock.notifications.push(options) }
    on(event: string, listener: () => void) { if (event === 'click') mock.noticeClicks.push(listener) }
    show() {}
  },
}))
import { GenerationMonitor } from '../../src/main/generation-monitor.ts'
import { pinCodexHome } from '../../src/main/codex-home-grant.ts'
import { MonitorTray, validateCompletions, validateDismissed, validateFailedSessionIds, validateTrayIssues, writeSettings } from '../../src/main/monitor-tray.ts'
import { formatLocalClock, STOPPED_RESET_NOTICE_BODY } from '../../src/shared/failure-text.ts'

const defaultOptions = { quota: true, done: false, openAtLogin: 'off' as const }

const utf8 = (slice: { data: Uint8Array } | null | undefined) => slice ? Buffer.from(slice.data).toString() : undefined
const defaultExplain = { enabled: false, projects: [], sensitiveWords: [], monthTokens: 0, monthLimit: 2_000_000, month: expect.stringMatching(/^\d{4}-\d{2}$/u) }
const healthy = { codex: 'ok', antigravity: 'ok', claude: 'ok' } as const
function observeAttention(report: NonNullable<MonitorBridge['reportAttention']>) {
  let next = Promise.withResolvers<boolean>()
  const reports = vi.fn((...args: Parameters<typeof report>) => {
    const received = report(...args)
    next.resolve(received)
    next = Promise.withResolvers<boolean>()
    return received
  })
  // 窗口先发布日志版本，主进程随后才核验并更新托盘。等本轮上报完成再改日志。
  const poll = (wake: () => void) => {
    const result = next.promise
    wake()
    return result
  }
  return { reports, first: next.promise, poll }
}

beforeEach(() => { mock.instances.length = 0; mock.notifications.length = 0; mock.noticeClicks.length = 0 })
it('deduplicates warnings, preserves them across source errors, and clears on recovery', () => {
  const focus = vi.fn()
  const tray = new MonitorTray('/synthetic.png', vi.fn(), focus, vi.fn())
  const issue = { project: '', sessionId: 'codex:/tmp/demo', stepId: 'fail', source: 'codex', kind: 'error', at: Date.now() } as const
  tray.update([], healthy, [issue.sessionId]); tray.update([issue], healthy, [issue.sessionId]); tray.update([issue], healthy, [issue.sessionId])
  expect(mock.notifications).toHaveLength(1)
  expect(mock.instances[0]?.title).toBe('1')
  mock.instances[0]?.handlers.click?.()
  expect(focus).toHaveBeenCalledWith(issue)
  tray.update([], { ...healthy, codex: 'error' }, [])
  expect(mock.instances[0]?.title).toBe('1')
  tray.update([], healthy, [])
  expect(mock.instances[0]?.title).toBe('')
  expect(JSON.stringify(mock.notifications)).not.toContain('/tmp/demo')
})
it('菜单和标题显示待办总数，菜单逐卡定位，清零后隐藏', () => {
  const focus = vi.fn()
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn(), focus)
  const native = mock.instances[0]!
  const menu = () => { native.handlers['right-click']!(); return native.menu! }
  expect(menu().some(item => item.label?.includes('等你处理'))).toBe(false)
  const cards = [{ id: 8, title: '甲' }, { id: 9, title: '乙' }]
  tray.setPending(cards)
  expect(native.title).toBe('等你处理 · 2')
  expect(menu()[0]).toEqual({ label: native.title, enabled: false })
  menu().find(item => item.label === '乙')!.click!()
  expect(focus).toHaveBeenLastCalledWith(9)
  tray.applySettings(['approval'])
  tray.announce(cards)
  expect(mock.notifications).toHaveLength(0)
  tray.setPending(cards.slice(0, 1))
  native.handlers.click!()
  expect(focus).toHaveBeenLastCalledWith(8)
  tray.setPending([])
  expect(native.title).toBe('')
  expect(menu().some(item => item.label?.includes('等你处理'))).toBe(false)
})

it('立项待办与中台、原生卡和关注项共存，关掉 Claude 时只减去立项', async () => {
  const show = vi.fn(), focus = vi.fn()
  const tray = new MonitorTray('/synthetic.png', show, vi.fn(), vi.fn(), vi.fn(), undefined, undefined, focus)
  const native = mock.instances[0]!
  const asks = ['网店：等你回答', '资料：等你确认调研'].map((title, i) => ({ key: 'committee:' + i, title }))
  const q = { project: '', sessionId: 'codex:/one', issueId: 'approval:q', source: 'codex', kind: 'approval', nativeKind: 'question', question: '选择颜色', at: Date.now() } as const
  const error = { project: '', sessionId: 'codex:/two', stepId: 'fail', source: 'codex', kind: 'error', at: Date.now() } as const
  tray.setPending([{ id: 1, title: '中台' }])
  tray.setCases(asks)
  await tray.update([q, error], healthy, [q.sessionId, error.sessionId])
  expect(native.title).toBe('等你处理 · 4 · 关注 1')
  native.handlers.click!()
  expect(native.menu!.map(item => item.label)).toEqual(expect.arrayContaining(['网店：等你回答', '资料：等你确认调研', '中台']))
  native.menu!.find(item => item.label === '资料：等你确认调研')!.click!()
  expect(focus).toHaveBeenCalledExactlyOnceWith('committee:1')
  expect(show).toHaveBeenCalledOnce()
  tray.applySettings(['approval'])
  expect(native.title).toBe('等你处理 · 4 · 关注 1')
  tray.applySettings(['claude'])
  expect(native.title).toBe('等你处理 · 2 · 关注 1')
  tray.applySettings([])
  tray.setCases([])
  expect(native.title).toBe('等你处理 · 2 · 关注 1')
})

it('项目停下来等他，那个会话自己也在问：只算一件，答完了项目那条再出来', async () => {
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn(), vi.fn(), undefined, undefined, vi.fn()), native = mock.instances[0]!
  tray.setCases([{ key: 'committee:1', title: '「网店」第 1 阶段做完了，等你验收', session: 'claude:/one' }, { key: 'committee:2', title: '「资料」在等你：登录', session: 'claude:/two' }])
  expect(native.title).toBe('等你处理 · 2')
  const asked = { project: '', sessionId: 'claude:/one', issueId: 'q', source: 'claude', kind: 'approval', question: '可以开始第 2 阶段吗？', at: Date.now() } as const
  await tray.update([asked], healthy, [asked.sessionId])
  expect(native.title).toBe('等你处理 · 2')
  native.handlers.click!()
  const labels = native.menu!.map(item => item.label)
  expect(labels).toContain('「资料」在等你：登录')
  expect(labels).not.toContain('「网店」第 1 阶段做完了，等你验收')
  tray.setCases([{ key: 'committee:1', title: '「网店」第 1 阶段做完了，等你验收', session: 'claude:/three' }])
  expect(native.title).toBe('等你处理 · 2')
  // 那个会话只是额度用完停下了，不是同一件事，各算各的。
  const stopped = { project: '', sessionId: 'claude:/three', issueId: 's', source: 'claude', kind: 'approval', summary: '额度用完', stopped: { reason: 'quota' }, at: Date.now() } as const
  await tray.update([stopped], healthy, [stopped.sessionId])
  expect(native.title).toBe('等你处理 · 2')
})

it('立项等他定的也算进菜单栏，和提醒是同几条，点了去那份立项书；关掉 Claude Code 不算', () => {
  const show = vi.fn(), focus = vi.fn(), tray = new MonitorTray('/synthetic.png', show, vi.fn(), vi.fn(), vi.fn(), undefined, undefined, focus), native = mock.instances[0]!
  const cases = [{ key: 'committee:1', title: '「整理资料」的立项书写好了，等你看' }, { key: 'committee:2', title: '「记账本」没建成，停在半路' }]
  tray.setCases(cases)
  expect(native.title).toBe('等你处理 · 2')
  native.handlers.click!()
  expect(native.menu!.map(item => item.label)).toEqual(expect.arrayContaining(['「整理资料」的立项书写好了，等你看', '「记账本」没建成，停在半路']))
  native.menu!.find(item => item.label?.startsWith('「记账本」'))!.click!()
  expect(focus).toHaveBeenCalledExactlyOnceWith('committee:2')
  tray.applySettings(['claude'])
  expect(native.title).toBe('')
  tray.applySettings([])
  tray.setCases(cases.slice(0, 1))
  expect(native.title).toBe('等你处理 · 1')
  native.handlers.click!()
  expect(focus).toHaveBeenLastCalledWith('committee:1')
  tray.setCases([])
  expect(native.title).toBe('')
})

it('打开监控台时就有等他答的立项：菜单栏数一件，点了切到那份；不要了就不再算', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tray-cases-'))), id = randomUUID(), dir = join(home, 'committee', id)
  for (const path of [dir, join(home, 'bin'), join(home, 'agent-tools/runs')]) await mkdir(path, { recursive: true })
  await writeFile(join(home, 'bin/codex-worker'), '')
  await writeFile(join(dir, 'case.json'), JSON.stringify({ id, idea: '整理一下我的资料。\n越快越好', at: Date.now(), stage: 'asking', questions: [{ id: randomUUID(), text: '给谁用？', options: ['自己', '同事'] }], answers: [], missing: [], seats: [], replies: {}, picks: {}, reports: {}, files: [] }))
  const host = await standaloneFixture(home)
  try {
    host.window.hide()
    // 有浮标以后，菜单栏只留图标，数写在浮标上。
    await vi.waitFor(() => expect(host.float.send.mock.lastCall).toEqual(['float:view', expect.objectContaining({ waiting: 1 })]))
    expect(host.title.mock.calls.every(([text]) => text === '')).toBe(true)
    expect((host.menu.mock.lastCall![0] as MenuItem[]).map(item => item.label)).toContain('「整理一下我的资料」有 1 个问题要你答')
    const focus = vi.fn(), off = host.bridge.dispatch!.onFocus!(focus)
    host.tray.emit('click')
    await vi.waitFor(() => expect(focus).toHaveBeenCalledExactlyOnceWith('committee:' + id))
    off()
    // 点浮标上的红点，只有一件就直接打开。
    const again = vi.fn(), stop = host.bridge.dispatch!.onFocus!(again)
    host.float.emit('float:press', 'waiting')
    await vi.waitFor(() => expect(again).toHaveBeenCalledExactlyOnceWith('committee:' + id))
    stop()
    expect(await host.bridge.dispatch!.committee!.drop(id)).toBe(true)
    await vi.waitFor(() => expect(host.float.send.mock.lastCall![1]).toMatchObject({ waiting: 0 }))
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('桌面浮标：装了派活脚本才有，设置、菜单栏和浮标自己都能关，重开应用还记得', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tray-float-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const without = await standaloneFixture(home)
  expect(without.float.open).toBe(false)
  expect((await without.bridge.settings!.get()).options).not.toHaveProperty('float')
  without.dispose()
  await mkdir(join(home, 'agent-tools/runs'), { recursive: true })
  const host = await standaloneFixture(home), settings = host.bridge.settings!
  const entry = () => (host.menu.mock.calls.map(([items]) => items as (MenuItem & { checked?: boolean })[]).findLast(items => items.some(item => item.label === '显示桌面浮标')))!.find(item => item.label === '显示桌面浮标')!
  try {
    expect(host.float.open).toBe(true)
    expect(entry().checked).toBe(true)
    entry().click!()
    expect(host.float.open).toBe(false)
    expect(entry().checked).toBe(false)
    expect((await settings.get()).options.float).toBe(false)
    expect((await settings.setOption('done', true)).options).toMatchObject({ done: true, float: false })
    expect((await settings.setOption('float', true)).options.float).toBe(true)
    expect(host.float.open).toBe(true)
    // 别的窗口冒充不了浮标。
    const before = host.menu.mock.calls.length
    host.float.handlers.emit('float:menu', { sender: {} })
    expect(host.menu.mock.calls.length).toBe(before)
    await settings.setOption('float', false)
  } finally { host.dispose() }
  const next = await standaloneFixture(home)
  try { expect(next.float.open).toBe(false) } finally { next.dispose() }
})

it('点浮标上的图标打开那一家的应用，没装时说一声；右键看手上的活', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tray-float-open-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await mkdir(join(home, 'agent-tools/runs'), { recursive: true })
  const host = await standaloneFixture(home)
  try {
    for (const item of ['codex', 'claude', 'antigravity', '别的', 'constructor']) host.float.emit('float:press', item)
    expect(host.openedApps).toEqual(['-b com.openai.codex', '-b com.anthropic.claudefordesktop', '-b com.google.antigravity'])
    expect(host.showMessageBox).not.toHaveBeenCalled()
    host.missingApps.add('com.google.antigravity')
    host.float.emit('float:press', 'antigravity')
    expect(host.showMessageBox.mock.lastCall![0].message).toBe('没打开 Antigravity')
    host.missingApps.add('com.openai.codex')
    host.float.emit('float:press', 'codex')
    expect(host.showMessageBox.mock.lastCall![0].message).toBe('没打开 ChatGPT（Codex）')
  } finally { host.dispose() }
})

it('从菜单栏或浮标上隐藏时设置页跟着变；没存上就说一声，勾和浮标都照旧', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tray-float-save-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await mkdir(join(home, 'agent-tools/runs'), { recursive: true })
  const host = await standaloneFixture(home), settings = host.bridge.settings!
  const last = (label: string) => host.menu.mock.calls.map(([items]) => items as (MenuItem & { checked?: boolean })[]).findLast(items => items.some(item => item.label === label))!.find(item => item.label === label)!
  const changed = vi.fn()
  host.pageWindow.addEventListener('monitor-settings-changed', changed)
  try {
    last('显示桌面浮标').click!()
    expect(changed).toHaveBeenCalledOnce()
    expect((await settings.get()).options.float).toBe(false)
    last('显示桌面浮标').click!()
    host.float.emit('float:menu', 'claude')
    last('隐藏浮标').click!()
    expect(changed).toHaveBeenCalledTimes(3)
    expect(host.float.open).toBe(false)
    last('显示桌面浮标').click!()
    // 设置文件的位置被占住，写不进去。
    await rm(join(home, 'monitor-options.json'), { force: true })
    await mkdir(join(home, 'monitor-options.json/占住'), { recursive: true })
    expect(() => last('显示桌面浮标').click!()).not.toThrow()
    expect(host.showMessageBox.mock.lastCall![0].message).toBe('浮标没能隐藏')
    expect(host.float.open).toBe(true)
    expect(last('显示桌面浮标').checked).toBe(true)
  } finally { host.dispose() }
})

it('浮标打不开时设置里不给开关，菜单栏接着写等你处理的数；存着的选择不改', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tray-float-fail-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await mkdir(join(home, 'agent-tools/runs'), { recursive: true })
  const host = await standaloneFixture(home, undefined, undefined, { floatError: true })
  try {
    await vi.waitFor(() => expect(host.float.open).toBe(false))
    expect((await host.bridge.settings!.get()).options).not.toHaveProperty('float')
    expect((host.menu.mock.lastCall![0] as MenuItem[]).map(item => item.label)).not.toContain('显示桌面浮标')
  } finally { host.dispose() }
  const next = await standaloneFixture(home)
  try { expect(next.float.open).toBe(true) } finally { next.dispose() }
})

it('锁屏时浮标的画面停住，解锁后接着动', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tray-float-lock-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  await mkdir(join(home, 'agent-tools/runs'), { recursive: true })
  const host = await standaloneFixture(home), seen = () => host.float.send.mock.lastCall![1]
  try {
    host.powerMonitor.emit('lock-screen')
    expect(seen()).toMatchObject({ stop: true })
    host.powerMonitor.emit('unlock-screen')
    expect(seen()).not.toHaveProperty('stop')
  } finally { host.dispose() }
})

it('同批新卡各有一条通知，点击时带回对应卡号', () => {
  const focus = vi.fn()
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn(), focus)
  tray.announce([{ id: 8, title: '甲' }, { id: 9, title: '乙' }])
  expect(mock.notifications).toEqual([{ title: '等你处理', body: '甲' }, { title: '等你处理', body: '乙' }])
  for (const click of mock.noticeClicks) click()
  expect(focus.mock.calls).toEqual([[8], [9]])
})

it('校验提醒项目和读取失败的会话编号，只接受已发现的同来源日志', () => {
  const issue = { sessionId: 'codex:/tmp/demo', source: 'codex', kind: 'error', at: 1, project: '项\n目' }
  const discovered = new Map([['/tmp/demo', { product: 'codex' }], ['/tmp/ag', { product: 'antigravity-cli' }]])
  expect(validateTrayIssues([issue], discovered)).toEqual([{ ...issue, project: '项目' }])
  for (const project of [null, 3, undefined, '项'.repeat(41)]) {
    expect(validateTrayIssues([{ ...issue, project }], discovered)).toEqual([])
  }
  expect(validateTrayIssues([issue], new Map())).toEqual([])
  expect(validateTrayIssues([{ ...issue, source: 'claude' }], discovered)).toEqual([])
  const groups = { codex: [issue.sessionId, 'codex:/tmp/unknown', 4], claude: ['claude:/tmp/demo'], antigravity: ['antigravity-cli:/tmp/ag'] }
  expect(validateFailedSessionIds(groups, discovered, new Set())?.ids).toEqual(new Set([issue.sessionId, 'antigravity-cli:/tmp/ag']))
  expect(validateFailedSessionIds({ ...groups, codex: Array(4097).fill(issue.sessionId) }, discovered, new Set())?.unavailable)
    .toEqual(new Set(['codex']))
})

it('initializes existing issues silently and counts all issues without repeated notifications', () => {
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  const items = Array.from({ length: 35 }, (_, i) => ({ project: '', sessionId: `codex:/tmp/${i}`, source: 'codex' as const, kind: 'error' as const, at: Date.now() + i }))
  const sessions = [...items.map(item => item.sessionId), 'claude:/tmp/new']
  tray.update(items, healthy, sessions); tray.update([...items].reverse(), healthy, sessions)
  expect(mock.instances[0]?.title).toBe('35')
  expect(mock.notifications).toHaveLength(0)
  tray.update([...items, { project: '', sessionId: 'claude:/tmp/new', source: 'claude', kind: 'approval', at: Date.now() }], healthy, sessions)
  expect(mock.notifications).toHaveLength(1)
  expect(mock.instances[0]?.title).toBe('等你处理 · 1 · 关注 35')
})

it('并行原生卡超过三十张时，菜单条目数与标题一致', () => {
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  const cards = Array.from({ length: 31 }, (_, i) => ({ project: '并行项目', sessionId: 'codex:/' + i,
    source: 'codex', kind: 'approval', nativeKind: 'question', issueId: 'approval:a', question: '选择 ' + i, at: Date.now() + i }) as const)
  tray.update(cards, healthy, cards.map(card => card.sessionId))
  const bar = mock.instances[0]!
  bar.handlers['right-click']!()
  expect(bar.title).toBe('等你处理 · 31')
  expect(bar.menu!.filter(item => item.label?.startsWith('Codex · 并行项目 · 选择'))).toHaveLength(31)
})

it('counts independent same-time approvals and updates a retried issue without another notification', () => {
  const focus = vi.fn()
  const tray = new MonitorTray('/synthetic.png', vi.fn(), focus, vi.fn())
  const a = { project: '', sessionId: 'claude:/tmp/demo', issueId: 'approval:a', source: 'claude', kind: 'approval', at: Date.now() } as const
  const b = { ...a, issueId: 'approval:b' }
  tray.update([], healthy, [a.sessionId])
  tray.update([a, b], healthy, [a.sessionId]); tray.update([a, b], healthy, [a.sessionId])
  expect(mock.instances[0]?.title).toBe('等你处理 · 2')
  expect(mock.notifications).toHaveLength(1)
  tray.update([b], healthy, [b.sessionId])
  expect(mock.instances[0]?.title).toBe('等你处理 · 1')
  mock.instances[0]?.handlers.click?.()
  expect(focus).toHaveBeenLastCalledWith(b)
  tray.update([], healthy, [a.sessionId])
  expect(mock.instances[0]?.title).toBe('')
  const fail = { ...a, issueId: 'failure:first', kind: 'error' as const, stepId: 'first' }
  tray.update([fail], healthy, [fail.sessionId])
  tray.update([{ ...fail, stepId: 'retry', at: a.at + 1 }], healthy, [a.sessionId])
  expect(mock.notifications).toHaveLength(2)
  mock.instances[0]?.handlers.click?.()
  expect(focus).toHaveBeenLastCalledWith({ ...fail, stepId: 'retry', at: a.at + 1 })
})

it('exposes complete file revisions, usage and change-only tray IPC through the bundled standalone preload while hidden', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-standalone-'))
  try {
    const dir = join(home, '.claude/projects/demo')
    const file = join(dir, 'one.jsonl')
    await mkdir(dir, { recursive: true })
    await writeFile(file, '{}\n')
    const host = await standaloneFixture(home)
    try {
      const { window, bridge } = host
      expect(await bridge.files()).toEqual([{ path: file, product: 'claude', identity: expect.any(String), size: 3, stamp: expect.any(String) }])
      expect(await bridge.read(file, 0, 10)).toEqual({ data: Buffer.from('{}\n'), size: 3, bytes: 3, version: expect.any(String) })
      expect(await bridge.readText(file, 10)).toBeNull()
      expect((await bridge.usage())?.antigravity?.state).toBe('missing')
      expect(window.options.webPreferences?.backgroundThrottling).toBeUndefined()
      window.emit('ready-to-show')
      const preventDefault = vi.fn()
      window.emit('close', { preventDefault })
      expect(preventDefault).toHaveBeenCalledOnce()
      expect(window.hidden).toBe(true)
      const health = (await bridge.health())!
      await bridge.reportAttention([], health, [])
      await bridge.reportAttention([], { ...health }, [])
      const issue = { project: '', sessionId: 'claude:' + file, issueId: 'approval:a', kind: 'approval', source: 'claude', at: Date.now() } as const
      await bridge.reportAttention([issue], health, [])
      await bridge.reportAttention([{ ...issue }], health, [])
      expect(host.invoke.mock.calls.filter(([name]) => name === 'monitor:attention')).toHaveLength(2)
      expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
      expect(host.notify).toHaveBeenCalledOnce()
      const focused = vi.fn()
      const stop = bridge.onAttentionFocus(focused)
      host.tray.emit('click')
      expect(focused).toHaveBeenCalledWith(issue)
      expect(window.hidden).toBe(false)
      await bridge.reportAttention([], { ...health, claude: 'error' }, [])
      expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
      await bridge.reportAttention([], health, [])
      expect(host.title).toHaveBeenLastCalledWith('')
      await bridge.reportAttention([issue], health, [])
      const replacement = { ...issue, issueId: 'approval:b' }
      await bridge.reportAttention([replacement], health, [issue.sessionId])
      host.tray.emit('click')
      expect(focused).toHaveBeenLastCalledWith(issue)
      await bridge.reportAttention([replacement], health, [])
      host.tray.emit('click')
      expect(focused).toHaveBeenLastCalledWith(replacement)
      stop()
    } finally { host.dispose() }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('filters cached menu items while muted approvals remain in the scan list', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-tray-settings-'))
  try {
    const path = join(home, '.claude/projects/demo/one.jsonl')
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, '{}\n')
    const host = await standaloneFixture(home)
    try {
      const bridge = host.bridge
      const settings = bridge.settings!
      expect(await settings.get()).toEqual({ version: '12.34.56', explain: defaultExplain, extraCodexHomes: [], disabled: [], options: defaultOptions })
      await bridge.files()
      await bridge.reportAttention([], healthy, [])
      await settings.set('approval', false)
      const sessionId = 'claude:' + path
      const ask = { project: '', sessionId, source: 'claude', kind: 'approval', at: Date.now() } as const
      const fail = { ...ask, kind: 'error' } as const
      await bridge.reportAttention([ask], healthy, [])
      expect(host.notify).not.toHaveBeenCalled()
      await bridge.files()
      expect(host.invoke).toHaveBeenLastCalledWith('monitor:files', [sessionId], false, expect.any(Number))
      await bridge.reportAttention([ask, fail], healthy, [])
      expect(host.title).toHaveBeenLastCalledWith('1')
      expect(host.notify).toHaveBeenCalledTimes(1)
      await bridge.reportAttention([], { ...healthy, claude: 'error' }, [])
      await settings.set('error', false)
      expect(host.title).toHaveBeenLastCalledWith('')
      await settings.set('approval', true)
      expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
      await settings.set('claude', false)
      expect(host.title).toHaveBeenLastCalledWith('')
      await settings.set('claude', true)
      expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
      expect(host.notify).toHaveBeenCalledTimes(1)
      const focus = vi.fn()
      const stop = bridge.onAttentionFocus(focus)
      host.tray.emit('click')
      expect(focus).toHaveBeenCalledWith(ask)
      stop()
    } finally { host.dispose() }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it.each([
  ['empty file', ''],
  ['empty object', '{}'],
  ['invalid JSON', '["keepInTray"'],
  ['invalid switch type', '["keepInTray",false]'],
])('opens the standalone window and tray with defaults for %s and preserves the original', async (_case, contents) => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-damaged-settings-'))
  const name = 'monitor-settings.json'
  const path = join(home, name)
  const backups = async () => (await readdir(home)).filter(file => file.startsWith(name + '.broken-'))
  try {
    await writeFile(path, contents)
    const host = await standaloneFixture(home)
    try {
      expect(await host.bridge.settings!.get()).toMatchObject({ disabled: [], settingsFileDamaged: true })
      host.window.emit('ready-to-show')
      host.window.close()
      expect(host.window.hidden).toBe(true)
      host.tray.emit('click')
      expect(host.window.hidden).toBe(false)
      expect(await readFile(path, 'utf8')).toBe(contents)
      expect(await backups()).toEqual([])
      expect(await host.bridge.settings!.set('approval', false)).toEqual({ version: '12.34.56', explain: defaultExplain, extraCodexHomes: [], disabled: ['approval'], options: defaultOptions })
      await host.bridge.settings!.set('claude', false)
      const saved = await backups()
      expect(saved).toHaveLength(1)
      expect(await readFile(join(home, saved[0]!), 'utf8')).toBe(contents)
    } finally { host.dispose() }
    const next = await standaloneFixture(home)
    try {
      expect(await next.bridge.settings!.get()).toEqual({ version: '12.34.56', explain: defaultExplain, extraCodexHomes: [], disabled: ['approval', 'claude'], options: defaultOptions })
    } finally { next.dispose() }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('keeps defaults and the warning when the settings path cannot be read or backed up', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-unreadable-settings-'))
  try {
    const path = join(home, 'monitor-settings.json')
    await mkdir(path)
    const host = await standaloneFixture(home)
    try {
      const settings = host.bridge.settings!
      await expect(settings.set('keepInTray', false)).rejects.toThrow()
      expect(await settings.get()).toMatchObject({ disabled: [], settingsFileDamaged: true })
      expect(await readdir(path)).toEqual([])
      host.window.emit('ready-to-show')
      host.window.close()
      expect(host.window.hidden).toBe(true)
    } finally { host.dispose() }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('restores close-to-quit before the renderer loads and accepts only main-frame boolean switches', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-window-settings-'))
  try {
    const first = await standaloneFixture(home)
    try {
      const hide = vi.spyOn(first.window, 'hide')
      first.window.close()
      expect(hide).toHaveBeenCalledOnce()
      expect(first.quit).not.toHaveBeenCalled()
      await expect(first.invoke('monitor:settings', 'other', false)).rejects.toThrow('Invalid monitor switch')
      await expect(first.invoke('monitor:settings', 'keepInTray', 'false')).rejects.toThrow('Invalid monitor switch')
      const frame = first.window.webContents.mainFrame
      const url = frame.url
      frame.url = 'about:blank'
      await expect(first.bridge.settings!.set('keepInTray', false)).rejects.toThrow('Unauthorized')
      frame.url = url
      await first.bridge.settings!.set('claude', false)
      await first.bridge.settings!.set('approval', false)
      await first.bridge.settings!.set('keepInTray', false)
    } finally { first.dispose() }
    const next = await standaloneFixture(home)
    try {
      expect((await next.bridge.settings!.get()).disabled).toEqual(['claude', 'approval', 'keepInTray'])
      const hide = vi.spyOn(next.window, 'hide')
      next.window.close()
      expect(hide).not.toHaveBeenCalled()
      expect(next.quit).toHaveBeenCalledOnce()
    } finally { next.dispose() }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('posts a new log failure to the tray through normal polling after the window is hidden', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-hidden-tray-'))
  try {
    const path = join(home, '.claude/projects/demo/claude.jsonl')
    await mkdir(join(path, '..'), { recursive: true })
    const timestamp = Date.now()
    await writeFile(path, JSON.stringify({ type: 'user', entrypoint: 'sdk-cli', timestamp, message: { content: '开始' } }) + '\n')
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const host = await standaloneFixture(home, () => { throw new Error('Recursive watch unavailable') })
    host.pageDocument.documentElement.dataset.foreground = 'false'
    vi.stubGlobal('document', host.pageDocument)
    vi.stubGlobal('dshDesktop', { generationMonitor: { ...host.bridge, processes: async () => null } })
    const stop = startMonitor(() => {})
    try {
      await vi.waitFor(() => expect(host.invoke.mock.calls.some(([name, items]) => name === 'monitor:attention' && Array.isArray(items))).toBe(true))
      host.window.emit('close', { preventDefault() {} })
      await appendFile(path, [
        { type: 'assistant', timestamp, message: { content: [{ type: 'tool_use', id: 'x', name: 'Bash', input: { command: 'test' } }] } },
        { type: 'user', timestamp, message: { content: [{ type: 'tool_result', tool_use_id: 'x', is_error: true }] } },
        { type: 'result', subtype: 'error_during_execution', is_error: true, timestamp },
      ].map(row => JSON.stringify(row) + '\n').join(''))
      vi.advanceTimersByTime(10_000)
      await vi.waitFor(() => expect(host.notify).toHaveBeenCalledOnce())
      expect(host.title).toHaveBeenLastCalledWith('1')
      expect(host.window.hidden).toBe(true)
    } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals(); host.dispose() }
  } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('rechecks active streams and pending-approval logs on the next poll with a silent live watch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-monitor-active-'))
  const dir = join(home, '.claude/projects/demo')
  const paths = ['first', 'second', 'pending', 'history'].map(name => join(dir, name + '.jsonl'))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await mkdir(dir, { recursive: true })
    for (const path of paths) { await writeFile(path, '{}\n'); await utimes(path, 100, 100) }
    const host = await standaloneFixture(home, () => Object.assign(new EventEmitter(), { close() {} }))
    try {
      const files = () => host.bridge.files()
      await files()
      vi.advanceTimersByTime(250)
      const before = await files()
      host.pageWindow.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: paths.slice(0, 2).map(path => 'claude:' + path) }))
      const approval = { project: '', sessionId: 'claude:' + paths[2], kind: 'approval', source: 'claude', at: Date.now() } as const
      await host.bridge.reportAttention([approval], (await host.bridge.health())!, [])
      for (const path of paths.slice(0, 3)) await appendFile(path, '[]\n')
      vi.advanceTimersByTime(1500)
      const after = await files()
      for (const path of paths.slice(0, 3)) {
        expect(after.find(file => file.path === path)).toMatchObject({ size: 6 })
        expect(after.find(file => file.path === path)?.stamp).not.toBe(before.find(file => file.path === path)?.stamp)
        expect(utf8(await host.bridge.read(path, 3, 100))).toBe('[]\n')
      }
      expect(after.find(file => file.path === paths[3])).toEqual(before.find(file => file.path === paths[3]))
    } finally { host.dispose() }
  } finally { vi.useRealTimers(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('keeps replayed approvals, errors and replies silent while an active rollout catches up', async () => {
  vi.useFakeTimers()
  const path = '/rollout'
  const id = 'codex:' + path
  const row = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n'
  const reply = (message: string) => row('event_msg', { type: 'agent_message', message })
  const ask = (call_id: string) => row('response_item', { type: 'function_call', name: 'request_user_input', call_id, arguments: '{}' })
  const block = (text: string) => text + '{}'.padEnd(MONITOR_READ_MAX - text.length - 1) + '\n'
  let body = block(row('session_meta', { id: 'rollout' }) + reply('oldest'))
    + block(ask('answered') + row('event_msg', { type: 'error' }) + reply('old history'))
    + block(row('response_item', { type: 'function_call_output', call_id: 'answered', output: 'ok' }))
    + block(row('event_msg', { type: 'task_started' })) + reply('end of initial history')
  let racing = true
  let wake = () => {}
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  const read = vi.fn<MonitorBridge['read']>(async (_path, offset, max) => {
    const text = body.slice(offset, offset + max)
    if (racing) body += '{}\n'
    return { data: Buffer.from(text), bytes: text.length, size: body.length, version: String(body.length), ...(racing && { grew: true as const }) }
  })
  const bridge: MonitorBridge = {
    read, files: async () => [{ path, product: 'codex', identity: path, size: body.length, stamp: String(body.length) }],
    health: async () => healthy, reportAttention: async (issues, health, failed) => { tray.update(issues, health, [id], [], new Set(failed)); return true },
    readText: async () => null, usage: async () => null, subscribe(cb) { wake = cb; return () => {} },
  }
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  let latest: MonitorSnapshot = { running: 0, sessions: [] }
  const stop = startMonitor((snapshot) => { latest = snapshot })
  window.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: [id] }))
  const poll = async () => { wake(); await vi.advanceTimersByTimeAsync(0) }
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(latest.conversations?.[id]?.messages.at(-1)?.text).toBe('old history')
    expect(latest.sessions[0]?.attention).toBeUndefined()
    expect(latest.sessions[0]?.attentions).toBeUndefined()
    expect(mock.notifications).toHaveLength(0)
    racing = false
    read.mockClear()
    body += reply('genuinely new')
    await poll()
    expect(latest.conversations?.[id]?.messages.at(-1)?.text).toBe('end of initial history')
    expect(read.mock.calls.some(([, offset]) => offset > 2 * MONITOR_READ_MAX)).toBe(true)
    await poll()
    expect(latest.conversations?.[id]?.messages.at(-1)?.text).toBe('genuinely new')
    expect(mock.notifications).toHaveLength(0)
    body += ask('live')
    await poll()
    await vi.waitFor(() => expect(latest.sessions[0]?.attention?.callId).toBe('live'))
    expect(mock.notifications).toHaveLength(1)
    read.mockClear()
    await poll()
    expect(mock.notifications).toHaveLength(1)
    expect(read).not.toHaveBeenCalled()
  } finally { stop(); tray.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it('opens only HTTP(S) destinations requested by the local main frame', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-links-'))
  const host = await standaloneFixture(home)
  try {
    const handle = host.handlers.get('monitor:open-external')!
    for (const href of ['file:///tmp/doc', 'javascript:alert(1)', 'custom://x', '//example.test', 'bad', null]) {
      expect(await handle(host.event, href)).toBe(false)
    }
    expect(await handle({ ...host.event, senderFrame: {} }, 'https://example.test')).toBe(false)
    expect(host.openExternal).not.toHaveBeenCalled()
    host.openExternal.mockRejectedValueOnce(new Error('system opener unavailable'))
    expect(await host.invoke('monitor:open-external', 'https://example.test/failure')).toBe(false)
    for (const href of ['https://example.test/path?q=1', 'http://example.test/']) {
      expect(await host.invoke('monitor:open-external', href)).toBe(true)
      expect(host.openExternal).toHaveBeenLastCalledWith(href)
    }
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('pushes native window focus, minimize, hide and restore through preload even when document.hidden is false', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-focus-'))
  const host = await standaloneFixture(home)
  try {
    const { window, pageDocument } = host
    window.emit('ready-to-show')
    const check = (event: string, expected: boolean) => {
      window.emit(event)
      expect(pageDocument.documentElement.dataset.foreground).toBe(String(expected))
    }
    check('focus', true)
    window.focused = false
    check('blur', false); check('show', false)
    window.focused = true
    window.minimized = true
    check('minimize', false); check('focus', false)
    window.minimized = false
    check('restore', true)
    window.hide()
    check('hide', false); check('focus', false)
    window.show()
    check('show', true)
    for (const target of [window, window.webContents]) {
      const destroyed = vi.spyOn(target, 'isDestroyed').mockReturnValue(true)
      window.emit('blur'); window.emit('hide'); window.emit('focus')
      expect(pageDocument.documentElement.dataset.foreground).toBe('true')
      const send = vi.spyOn(window.webContents, 'send')
      window.emit('restore'); window.emit('minimize')
      expect(send).not.toHaveBeenCalled()
      send.mockRestore(); destroyed.mockRestore()
    }
    pageDocument.hidden = true
    pageDocument.dispatchEvent(new Event('visibilitychange'))
    expect(pageDocument.documentElement.dataset.foreground).toBe('false')
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('窗口失焦后主进程每十秒唤醒一次，重新聚焦后取消待执行的后台采样', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-background-'))
  vi.useFakeTimers()
  const host = await standaloneFixture(home, () => { throw new Error('无文件监听') })
  try {
    const wake = vi.fn()
    const stop = host.bridge.subscribe(wake)
    host.window.emit('ready-to-show')
    host.window.focused = false
    host.window.emit('blur')
    await host.bridge.files()
    await host.bridge.files()
    vi.advanceTimersByTime(9999)
    expect(wake).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(wake).toHaveBeenCalledTimes(1)
    await host.bridge.files()
    host.window.focused = true
    host.window.emit('focus')
    await host.bridge.files()
    vi.advanceTimersByTime(10_000)
    expect(wake).toHaveBeenCalledTimes(1)
    stop()
  } finally { host.dispose(); vi.useRealTimers(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('副屏失焦仍可见，最小化、隐藏、锁屏、休眠或页面隐藏时暂停', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-visible-'))
  const host = await standaloneFixture(home)
  try {
    const { window, powerMonitor, pageDocument, pageWindow } = host
    window.emit('ready-to-show')
    const seen: string[] = []
    pageWindow.addEventListener('monitor-visible', () => seen.push(pageDocument.documentElement.dataset.visible!))
    const check = (visible: boolean) => {
      expect(pageDocument.documentElement.dataset.visible).toBe(String(visible))
      expect(seen.at(-1)).toBe(String(visible))
    }
    window.focused = false
    window.webContents.emit('did-finish-load')
    window.emit('blur')
    check(true)
    expect(pageDocument.documentElement.dataset.foreground).toBe('false')
    window.minimized = true
    window.emit('minimize')
    check(false)
    window.minimized = false
    window.emit('restore')
    check(true)
    window.hide()
    window.emit('hide')
    check(false)
    powerMonitor.emit('lock-screen')
    window.show()
    window.emit('show')
    check(false)
    powerMonitor.emit('suspend')
    powerMonitor.emit('unlock-screen')
    check(false)
    powerMonitor.emit('resume')
    check(true)
    powerMonitor.emit('lock-screen')
    check(false)
    window.webContents.emit('did-finish-load')
    check(false)
    pageDocument.hidden = true
    pageDocument.dispatchEvent(new Event('visibilitychange'))
    powerMonitor.emit('unlock-screen')
    check(false)
    pageDocument.hidden = false
    pageDocument.dispatchEvent(new Event('visibilitychange'))
    check(true)
    pageDocument.hidden = true
    pageDocument.dispatchEvent(new Event('visibilitychange'))
    check(false)
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('窗口仍是当前窗口时锁屏或休眠，外层动效也停；解锁、唤醒后恢复', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-locked-'))
  const host = await standaloneFixture(home)
  try {
    const { window, powerMonitor, pageDocument } = host
    const foreground = () => pageDocument.documentElement.dataset.foreground
    window.focused = true
    window.emit('ready-to-show')
    window.webContents.emit('did-finish-load')
    expect(foreground()).toBe('true')
    for (const [stop, resume] of [['lock-screen', 'unlock-screen'], ['suspend', 'resume']] as const) {
      powerMonitor.emit(stop)
      expect(foreground()).toBe('false')
      expect(pageDocument.documentElement.dataset.visible).toBe('false')
      window.emit('focus')
      expect(foreground()).toBe('false')
      powerMonitor.emit(resume)
      expect(foreground()).toBe('true')
      expect(pageDocument.documentElement.dataset.visible).toBe('true')
    }
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('仅授权手动选择的额外目录，重启后保留选择和撤权结果', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-extra-codex-')))
  const primary = join(home, '.codex'), worker = join(home, 'custom-codex-home'), custom = join(home, 'review')
  const log = (root: string) => join(root, 'sessions/2026/12/02/rollout-example.jsonl')
  for (const root of [primary, worker, custom]) {
    await mkdir(join(root, 'sessions/2026/12/02'), { recursive: true })
    await writeFile(log(root), '{}\n')
  }
  let host = await standaloneFixture(home)
  try {
    const settings = host.bridge.settings!
    await settings.set('approval', false)
    expect((await settings.get()).extraCodexHomes).toEqual([])
    expect((await host.bridge.files()).map(file => file.path)).toEqual([log(primary)])
    expect(await host.bridge.read(log(custom), 0, 20)).toBeNull()
    await expect(host.invoke('monitor:settings', 'addCodexHome', custom)).rejects.toThrow()
    expect(host.chooseRoot).not.toHaveBeenCalled()
    host.chooseRoot.mockResolvedValueOnce({ canceled: false, filePaths: [worker] })
    expect((await settings.addCodexHome()).extraCodexHomes).toEqual([worker])
    expect((await host.bridge.files()).map(file => file.path).sort()).toEqual([log(primary), log(worker)].sort())
    host.chooseRoot.mockResolvedValue({ canceled: false, filePaths: [custom] })
    expect((await settings.addCodexHome()).extraCodexHomes).toEqual([worker, custom])
    const listed = await host.bridge.files()
    expect(listed.find(file => file.path === log(custom))?.product).toBe('codex')
    expect(utf8(await host.bridge.read(log(custom), 0, 20))).toBe('{}\n')
    await settings.removeCodexHome(worker)
    expect(await host.bridge.read(log(worker), 0, 20)).toBeNull()
    host.dispose()
    // 5.14.1 reads and updates just its array of disabled switches.
    const switches = join(home, 'monitor-settings.json')
    expect(JSON.parse(await readFile(switches, 'utf8'))).toEqual(['approval'])
    await writeFile(switches, JSON.stringify(['approval', 'error']))
    host = await standaloneFixture(home)
    expect((await host.bridge.settings!.get()).disabled).toEqual(['approval', 'error'])
    expect((await host.bridge.settings!.get()).extraCodexHomes).toEqual([custom])
    expect((await host.bridge.files()).map(file => file.path).sort()).toEqual([log(primary), log(custom)].sort())
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('窗口创建后只补写核验通过的授权，缺少卷标识且设备号已变的旧目录保留重选提示', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-grant-upgrade-')))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const roots = ['旧目录', '已换设备号', '可核对卷'].map(name => join(home, name))
  for (const root of roots) await mkdir(join(root, 'sessions'), { recursive: true })
  const [first, second, third] = roots.map(pinCodexHome)
  const { volume: _firstVolume, ...old } = first!
  const { volume: _secondVolume, ...unverified } = second!
  const changedDevice = (identity: string) => identity.split(':')
    .map((part, i) => i % 3 ? part : String(BigInt(part) + 1n)).join(':')
  unverified.identity = changedDevice(unverified.identity)
  const beforeRestart = { ...third!, identity: changedDevice(third!.identity) }
  const grantsPath = join(home, 'monitor-codex-homes.json')
  await writeFile(grantsPath, JSON.stringify([old, unverified, beforeRestart]))
  // 授权核验读真实目录，避免调度延迟触发网络卷的探测期限。
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => { vi.useRealTimers() })
  const host = await standaloneFixture(home)
  // 每份补写的授权都会触发一次目录变更。没有卷标识的平台不补写。
  let pending = [first, third].filter(grant => grant!.volume).length
  const updated = Promise.withResolvers<void>()
  const stop = host.bridge.subscribe(revoked => { if (revoked && --pending === 0) updated.resolve() })
  try {
    const settings = await host.bridge.settings!.get()
    expect(settings.extraCodexHomes).toEqual(roots)
    expect(settings.invalidCodexHomes).toEqual(third!.volume ? [second!.path] : [second!.path, third!.path])
    if (pending > 0) await updated.promise
    expect(JSON.parse(await readFile(grantsPath, 'utf8'))).toEqual([first, unverified, third!.volume ? third : beforeRestart])
  } finally { stop(); host.dispose() }
})

it('requires reselection when a selected sessions directory or its home changes identity', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-grant-')))
  const root = join(home, 'worker')
  const sessions = join(root, 'sessions')
  const other = join(home, 'other')
  const day = '2026/12/02'
  const log = join(sessions, day, 'rollout-fixture.jsonl')
  await mkdir(root)
  await mkdir(other)
  await symlink(other, sessions)
  let host = await standaloneFixture(home)
  try {
    const select = () => {
      host.chooseRoot.mockResolvedValue({ canceled: false, filePaths: [root] })
      return host.bridge.settings!.addCodexHome()
    }
    await expect(select()).rejects.toThrow('sessions')
    await rm(sessions)
    await mkdir(join(sessions, day), { recursive: true })
    await writeFile(log, '{}\n')
    await select()
    await host.bridge.files()
    expect(await host.bridge.read(log, 0, 20)).toBeTruthy()
    const monitor = new GenerationMonitor(undefined, {}, home, undefined, [pinCodexHome(root)])
    expect((await monitor.resumeCatalog('codex', root))?.has(log)).toBe(true)
    // Preserve the file and its inode: only the authorized directory target changed.
    await rename(sessions, join(root, 'previous'))
    await symlink(join(root, 'previous'), sessions)
    expect((await monitor.resumeCatalog('codex', root))?.has(log)).toBe(false)
    monitor.close()
    expect(await host.bridge.read(log, 0, 20)).toBeNull()
    expect(await host.bridge.files()).toEqual([])
    host.dispose()
    host = await standaloneFixture(home)
    expect(await host.bridge.files()).toEqual([])
    expect((await host.bridge.settings!.get()).invalidCodexHomes).toEqual([root])
    await select()
    expect(await host.bridge.files()).toHaveLength(1)
    await rename(root, root + '-old')
    await mkdir(root)
    await rename(join(root + '-old', 'previous'), join(root, 'previous'))
    await symlink(join(root, 'previous'), sessions)
    expect(await host.bridge.read(log, 0, 20)).toBeNull()
    expect(await host.bridge.files()).toEqual([])
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('purges the window and tray when the last Codex home is removed while the primary is absent', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-withdrawn-')))
  const root = join(home, 'custom-codex-home')
  const dir = join(root, 'sessions/2026/12/02')
  const log = join(dir, 'rollout-example.jsonl')
  await mkdir(dir, { recursive: true })
  await writeFile(log, JSON.stringify({ timestamp: Date.now(), type: 'turn.failed', error: { message: 'quota exceeded' } }) + '\n')
  const host = await standaloneFixture(home)
  host.chooseRoot.mockResolvedValueOnce({ canceled: false, filePaths: [root] })
  expect((await host.bridge.settings!.addCodexHome()).extraCodexHomes).toContain(root)
  const { reports, first } = observeAttention(host.bridge.reportAttention)
  vi.stubGlobal('dshDesktop', { generationMonitor: { ...host.bridge, reportAttention: reports, chat: undefined, processes: async () => null, usage: async () => null } })
  let snapshot: MonitorSnapshot = { running: 0, sessions: [] }
  const stop = startMonitor(value => { snapshot = value })
  try {
    expect(await first).toBe(true)
    expect(host.title).toHaveBeenLastCalledWith('1')
    expect(snapshot.sessions[0]?.attention?.label).toBe('额度不足')
    await host.bridge.settings!.removeCodexHome(root)
    expect(host.title).toHaveBeenLastCalledWith('')
    expect(snapshot.sessions).toEqual([])
    await vi.waitFor(() => expect(snapshot.health?.codex?.status).toBe('missing'))
    expect(snapshot.sessions).toEqual([])
    expect(await host.bridge.read(log, 0, 1)).toBeNull()
  } finally { stop(); host.dispose(); vi.unstubAllGlobals(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('migrates a combined settings file without granting unverified paths and allows picker confirmation', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-migrate-')))
  const worker = join(home, 'work')
  const dir = join(worker, 'sessions/2026/12/02')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'rollout-fixture.jsonl'), '{}\n')
  const switches = join(home, 'monitor-settings.json')
  await writeFile(switches, JSON.stringify({ disabled: ['error'], extraHomes: [worker] }))
  const host = await standaloneFixture(home)
  try {
    expect((await host.bridge.settings!.get()).invalidCodexHomes).toEqual([worker])
    expect(JSON.parse(await readFile(switches, 'utf8'))).toEqual(['error'])
    expect(await host.bridge.files()).toEqual([])
    host.chooseRoot.mockResolvedValue({ canceled: false, filePaths: [worker] })
    expect((await host.bridge.settings!.addCodexHome()).invalidCodexHomes).toBeUndefined()
    expect(await host.bridge.files()).toHaveLength(1)
  } finally { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('同批原生通知各自跳回来源，失败时定位原卡，静音保留计数', async () => {
  const focus = vi.fn()
  const open = vi.fn(async (_id: string, decision?: string) => decision === 'approval:p' ? { ok: false as const, reason: 'missing-window' as const } : { ok: true as const })
  const tray = new MonitorTray('/synthetic.png', vi.fn(), focus, vi.fn(), vi.fn(), open)
  const q = { project: '', sessionId: 'claude:/one', issueId: 'approval:q', source: 'claude', kind: 'approval', nativeKind: 'question', question: '选一个时间', at: Date.now() } as const
  const p = { ...q, project: '发布', sessionId: 'codex:/two', source: 'codex', issueId: 'approval:p', nativeKind: 'plan', question: '' } as const
  const permission = { ...q, issueId: 'approval:auth', nativeKind: 'permission' } as const
  tray.update([], healthy, [q.sessionId, p.sessionId])
  tray.setPending([{ id: 99, title: '中台' }])
  tray.update([q, p, permission], healthy, [q.sessionId, p.sessionId])
  tray.update([q, p, permission], healthy, [q.sessionId, p.sessionId])
  expect(mock.notifications).toEqual([{ title: 'Claude Code在等你选择', body: '选一个时间' },
    { title: 'Codex · 发布 在等你确认计划', body: '打开原会话处理' }, { title: 'Claude Code在等你批准', body: '选一个时间' }])
  for (const click of mock.noticeClicks) await click()
  expect(open.mock.calls).toEqual([[q.sessionId, q.issueId], [p.sessionId, p.issueId], [permission.sessionId, permission.issueId]])
  expect(focus).toHaveBeenCalledExactlyOnceWith({ ...p, openFailed: true })
  expect(mock.instances[0]?.title).toBe('等你处理 · 4')
  tray.update([{ ...q, issueId: 'approval:muted' }], healthy, [q.sessionId], ['approval'])
  expect(mock.notifications).toHaveLength(3)
  expect(mock.instances[0]?.title).toBe('等你处理 · 2')
})

it('菜单显示项目和截断题干，点击原生项核对待办并跳回', async () => {
  const show = vi.fn(), focus = vi.fn()
  const jump = vi.fn().mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(new Error('定位失败'))
    .mockResolvedValueOnce({ ok: false, reason: 'decision-resolved' })
  const tray = new MonitorTray('/synthetic.png', show, focus, vi.fn(), vi.fn(), jump)
  const question = { sessionId: 'codex:/demo', project: '演示', issueId: 'approval:a', source: 'codex', kind: 'approval',
    nativeKind: 'question', question: '请决定' + '🙂'.repeat(45), at: Date.now() } as const
  const plan = { ...question, issueId: 'approval:b', project: '', nativeKind: 'plan', question: '' } as const
  const failure = { sessionId: question.sessionId, project: '演示', source: 'codex', kind: 'error', at: Date.now() + 1 } as const
  const ask = { ...failure, kind: 'approval' } as const
  tray.update([question, plan, failure, ask], healthy, [question.sessionId])
  const menu = () => { const bar = mock.instances[0]!; bar.handlers['right-click']!(); return bar.menu! }
  const items = menu()
  const card = items.find(item => item.label?.startsWith('Codex · 演示 · 请决定'))!
  expect(card.label).toMatch(/🙂…$/u)
  expect(Array.from(card.label!)).toHaveLength(40)
  expect(items.some(item => item.label === 'Codex · 等你确认计划')).toBe(true)
  await card.click!()
  await card.click!()
  await card.click!()
  expect(jump.mock.calls).toEqual(Array(3).fill([question.sessionId, question.issueId]))
  expect(focus).toHaveBeenCalledExactlyOnceWith({ ...question, openFailed: true })
  expect(show).toHaveBeenCalledOnce()
  items.find(item => item.label?.includes('演示 · 出错'))!.click!()
  expect(focus).toHaveBeenLastCalledWith(failure)
  items.find(item => item.label?.includes('演示 · 等你处理'))!.click!()
  expect(focus).toHaveBeenLastCalledWith(ask)
  tray.update([plan], healthy, [plan.sessionId])
  tray.update([{ ...plan, project: '新项目' }], healthy, [plan.sessionId])
  expect(menu().some(item => item.label === 'Codex · 新项目 · 等你确认计划')).toBe(true)
  await card.click!()
  expect(jump).toHaveBeenCalledTimes(3)
  expect(show).toHaveBeenCalledTimes(2)
})

it('同家一份日志读失败时保留旧卡，其他会话当轮提醒，恢复后按实况增删', async () => {
  let changed!: (event: string, name: string) => void
  const { host, a, b } = await reviewHost((root, _options, listener) => {
    if (root.endsWith('/.claude/projects')) changed = listener
    return Object.assign(new EventEmitter(), { close() {} })
  })
  const timestamp = Date.now()
  const tool = (id: string) => JSON.stringify({ timestamp, type: 'assistant', cwd: '/work/项目',
    message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id, input: { questions: [{ question: id }] } }] } }) + '\n'
  await writeFile(a, tool('原卡'))
  const failed = new Set([a, b])
  const { poll } = await pollReviewHost(host.bridge, async (path, offset, max) =>
    failed.has(path) ? null : host.bridge.read(path, offset, max))

  failed.delete(a)
  await poll()
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
  expect(host.notify).not.toHaveBeenCalled()
  failed.clear()
  await poll()

  failed.add(a)
  await writeFile(a, tool('新待办')) // 与原卡字节数不同，不依赖文件时间精度
  await appendFile(b, tool('乙'))
  await poll()
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2')
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '乙' }))
  const last = host.invoke.mock.calls.filter(([name]) => name === 'monitor:attention').at(-1)!
  expect(last[3]).toEqual({ codex: [], claude: ['claude:' + a], antigravity: [] })

  await writeFile(b, '{}\n')
  await poll()
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
  // 让甲的改写事件晚于上一轮清单，恢复读取时必须重新核对磁盘。
  changed('change', 'demo/a.jsonl')
  failed.clear()
  expect(await poll()).toBe(true)
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['乙', '新待办'])

  await writeFile(a, '{}\n')
  await poll()
  expect(host.title).toHaveBeenLastCalledWith('')
})

it('已销卡的旧通知打开监控台，轮询前刚处理的卡也不定位失败', async () => {
  const show = vi.fn(), focus = vi.fn()
  const jump = vi.fn(async () => ({ ok: false as const, reason: 'decision-resolved' as const }))
  const tray = new MonitorTray('/synthetic.png', show, focus, vi.fn(), vi.fn(), jump)
  const q = { project: '', sessionId: 'claude:/one', issueId: 'approval:a', source: 'claude', kind: 'approval', nativeKind: 'question', question: '首题', at: Date.now() } as const
  const b = { ...q, issueId: 'approval:b' }
  tray.update([], healthy, [q.sessionId])
  tray.update([q, b], healthy, [q.sessionId])
  tray.update([b], healthy, [b.sessionId])
  await mock.noticeClicks[0]!()
  expect(jump).not.toHaveBeenCalled()
  await mock.noticeClicks[1]!()
  expect(jump).toHaveBeenCalledExactlyOnceWith(b.sessionId, b.issueId)
  expect(show).toHaveBeenCalledTimes(2)
  expect(focus).not.toHaveBeenCalled()
})

it('opens the monitor when a Codex question is answered during the notification click’s directory scan', async () => {
  const { sessionOpener } = await import('../../src/main/open-session.ts')
  const home = await realpath(await mkdtemp(join(tmpdir(), 'tray-codex-resolved-')))
  const monitor = new GenerationMonitor(undefined, {}, home)
  try {
    const root = join(home, '.codex/sessions/2022/01/01')
    const uuid = 'aaaaaaaa-1111-2222-3333-0123456789ab'
    const path = join(root, 'rollout-' + uuid + '.jsonl')
    const sessionId = 'codex:' + path
    const row = (payload: object) => JSON.stringify({ type: 'response_item', timestamp: Date.now(), payload }) + '\n'
    await mkdir(root, { recursive: true })
    const header = JSON.stringify({ type: 'session_meta', payload: { id: uuid } }) + '\n'
    await writeFile(path, header +
      row({ type: 'function_call', name: 'request_user_input_async', call_id: 'ask' }) +
      row({ type: 'function_call_output', call_id: 'ask', output: '{"accepted":true}' }))
    const [file] = await monitor.files()
    const catalog = vi.fn(async () => {
      const reply = JSON.stringify([{ questionItemId: JSON.stringify(['request_user_input_async', 'ask', 0]), answer: '甲' }])
      await appendFile(path, row({ type: 'message', role: 'user', content: [
        { type: 'input_text', text: '<send_user_message_question_reply>' + reply + '</send_user_message_question_reply>' },
      ] }))
      return monitor.resumeCatalog('codex')
    })
    const external = vi.fn(async () => {})
    const jump = vi.fn(sessionOpener({ home, lookup: id => monitor.discovered.get(id.slice(6)),
      processes: async () => null, codexCatalog: catalog, openExternal: external }))
    const show = vi.fn(), focus = vi.fn()
    const tray = new MonitorTray('/synthetic.png', show, focus, vi.fn(), vi.fn(), jump)
    tray.update([], healthy, [sessionId])
    tray.update([{ project: '', sessionId, issueId: `approval:${file!.identity}:question:byte:${Buffer.byteLength(header)}:0`, source: 'codex', kind: 'approval', nativeKind: 'question', question: '选一个', at: Date.now() }], healthy, [sessionId])
    await mock.noticeClicks[0]!()
    expect(catalog).toHaveBeenCalledOnce()
    await expect(jump.mock.results[0]?.value).resolves.toEqual({ ok: false, reason: 'decision-resolved' })
    expect(show).toHaveBeenCalledOnce()
    expect(focus).not.toHaveBeenCalled()
    expect(external).not.toHaveBeenCalled()
  } finally { monitor.close(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

async function reviewHost(watch?: Parameters<typeof standaloneFixture>[1]) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'notice-review-')))
  const extra = join(home, 'custom-codex-home')
  const a = join(home, '.claude/projects/demo/a.jsonl'), b = join(home, '.claude/projects/demo/b.jsonl')
  const c = join(extra, 'sessions/2026/12/06/rollout-c.jsonl')
  for (const path of [a, b, c]) {
    await mkdir(join(path, '..'), { recursive: true })
    await writeFile(path, '{}\n')
  }
  const host = await standaloneFixture(home, watch ?? (() => { throw new Error('测试使用轮询') }))
  onTestFinished(async () => { host.dispose(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) })
  host.chooseRoot.mockResolvedValueOnce({ canceled: false, filePaths: [extra] })
  expect((await host.bridge.settings!.addCodexHome()).extraCodexHomes).toContain(extra)
  const card = (path: string, id = 'a') => {
    const source = path === c ? 'codex' : 'claude'
    return { sessionId: source + ':' + path, project: '演示', source, kind: 'approval', issueId: 'approval:' + id,
      nativeKind: 'question', question: '如何发布？', at: Date.now() } as const
  }
  return { host, a, b, c, extra, card }
}

it('启动时的 Claude 下一步只计数，新题替换后通知并从通知跳回', async () => {
  const { host, a } = await reviewHost()
  const cli = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const local = 'local_11111111-2222-3333-4444-555555555555'
  const path = join(a, '..', cli + '.jsonl')
  const mappings = join(a, '../../../sessions')
  await mkdir(mappings, { recursive: true })
  await writeFile(join(mappings, '123.json'), JSON.stringify({ sessionId: cli, hostSessionId: local }))
  const ask = (id: string) => JSON.stringify({ timestamp: Date.now(), type: 'assistant',
    message: { content: [nextStep(id, { ask: id })] } }) + '\n'
  const receipt = (id: string, failed = false) => JSON.stringify({ timestamp: Date.now(), ...nextStepResult(id, failed) }) + '\n'
  await writeFile(path, ask('挑一张封面') + receipt('挑一张封面'))
  const { reports, first, poll } = observeAttention(host.bridge.reportAttention)
  let wake = () => {}
  let version: string | undefined
  const bridge = { ...host.bridge, usage: async () => null, processes: async () => null, reportAttention: reports,
    subscribe(listener: () => void) { wake = listener; return () => {} } }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const stop = startMonitor(snapshot => { version = snapshot.sessions.find(s => s.id === 'claude:' + path)?.logVersion })
  onTestFinished(() => { stop(); vi.unstubAllGlobals() })
  expect(await first).toBe(true)
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
  expect(host.notify).not.toHaveBeenCalled()
  const appendAndPoll = async (rows: string) => {
    const previous = version
    await appendFile(path, rows)
    expect(await poll(wake)).toBe(true)
    expect(version).not.toBe(previous)
  }
  await appendAndPoll(ask('挑一个图标') + receipt('其他编号'))
  expect.soft(reports.mock.lastCall?.[0]).toEqual([])
  expect.soft(host.notify).not.toHaveBeenCalled()
  await appendAndPoll(receipt('挑一个图标'))
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '挑一个图标' }))
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
  const opened = Promise.withResolvers<void>()
  host.openExternal.mockImplementationOnce(async () => opened.resolve())
  host.notifications[0]!.emit('click')
  await opened.promise
  expect(host.openExternal).toHaveBeenCalledExactlyOnceWith('claude://code/continue?session=' + local)
  const oldId = reports.mock.lastCall?.[0][0]?.issueId
  await appendAndPoll(ask('挑一个图标') + receipt('挑一个图标'))
  expect(reports.mock.lastCall?.[0][0]?.issueId).toBe(oldId)
  await appendAndPoll(ask('未展示'))
  expect.soft(reports.mock.lastCall?.[0]).toEqual([])
  await appendAndPoll(receipt('未展示', true))
  await appendAndPoll(ask('未展示') + receipt('未展示'))
  expect(reports.mock.lastCall?.[0]).toEqual([])
  expect(host.notify).toHaveBeenCalledTimes(1)
})

it.each(['原样重写', '单条新回复'])('下一步到期后的托盘通知，%s', async mode => {
  const { host, a } = await reviewHost()
  const at = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(at + 2000)
  const row = (value: object) => JSON.stringify({ timestamp: at, ...value }) + '\n'
  const call = row({ type: 'assistant', message: { content: [nextStep('目录', { ask: '选目录' })] } })
  const end = (text: string, id: string) => row({ type: 'assistant', timestamp: at + 1000, uuid: id,
    message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } })
  const closing = end('继续吗？', '收尾')
  await writeFile(a, call + row(nextStepResult('目录')) + closing)
  const { reports, first, poll } = observeAttention(host.bridge.reportAttention)
  let wake = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: { ...host.bridge, reportAttention: reports,
    subscribe(fn: () => void) { wake = fn; return () => {} } } })
  const stop = startMonitor(() => {})
  onTestFinished(() => { stop(); clock.mockRestore(); vi.unstubAllGlobals() })
  await first
  expect(reports.mock.lastCall?.[0]).toHaveLength(1)
  await appendFile(a, mode === '原样重写' ? call + closing : end('换一个目录吗？', '新回复'))
  clock.mockReturnValue(at + 86_400_001)
  const count = reports.mock.calls.length
  await poll(wake)
  expect(reports.mock.calls.length).toBeGreaterThan(count)
  expect.soft(reports.mock.lastCall?.[0]).toHaveLength(mode === '原样重写' ? 0 : 1)
  expect(host.notify).toHaveBeenCalledTimes(mode === '原样重写' ? 0 : 1)
})

it('检查一份日志失败只保留该会话，其他日志当轮通知，失败路径不能读取', async () => {
  const { host, a, b, card } = await reviewHost()
  const first = card(a), second = card(b)
  await host.bridge.files()
  await host.bridge.reportAttention([first], healthy, [])
  await rename(a, a + '.saved')
  await symlink(a, a)
  await host.bridge.files()
  expect(await host.bridge.health()).toMatchObject({ claude: 'ok', failedSessionIds: [first.sessionId] })
  expect(await host.bridge.read(a, 0, 10)).toBeNull()
  await host.bridge.reportAttention([second], healthy, [first.sessionId])
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2')
  expect(host.notify).toHaveBeenCalledOnce()
  await rm(a)
  await rename(a + '.saved', a)
  await host.bridge.files()
  await host.bridge.reportAttention([second], healthy, [])
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
})

it('失败列表溢出只冻结对应来源，其他来源仍能新增和清除', async () => {
  const { host, a, b, c, card } = await reviewHost()
  const claude = card(a), codex = card(c)
  await host.bridge.files()
  await host.bridge.reportAttention([claude], healthy, [])
  const failed = Array(4097).fill(card(b).sessionId)
  await host.bridge.reportAttention([codex], healthy, failed)
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2')
  expect(host.notify).toHaveBeenCalledOnce()
  await host.bridge.reportAttention([], healthy, failed)
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
})

it('相同上报在主进程确认前可重试，确认后才去重', async () => {
  const { host } = await reviewHost()
  const report = () => host.bridge.reportAttention([], healthy, [])
  expect(await report()).toBe(false)
  expect(await report()).toBe(false)
  await host.bridge.files()
  expect(await report()).toBe(true)
  expect(await report()).toBe(true)
  expect(host.invoke.mock.calls.filter(([name]) => name === 'monitor:attention')).toHaveLength(3)
})

it('启动读失败的会话恢复时静默，来源就绪后新会话的首卡立即通知', async () => {
  const { host, a, b, card } = await reviewHost()
  const old = card(a), fresh = card(a, '新'), sibling = card(b)
  await host.bridge.files()
  await host.bridge.reportAttention([sibling], healthy, [old.sessionId])
  await host.bridge.reportAttention([old, sibling], healthy, [])
  expect(host.notify).not.toHaveBeenCalled()
  await host.bridge.reportAttention([old, fresh, sibling], healthy, [])
  expect(host.notify).toHaveBeenCalledOnce()
  const later = a + '.new.jsonl'
  await writeFile(later, '{}\n')
  await host.bridge.files()
  const same = [old, fresh, sibling, card(later)]
  await host.bridge.reportAttention(same, healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(2)
  const blank = a + '.empty.jsonl'
  await writeFile(blank, '{}\n')
  await host.bridge.files()
  await host.bridge.reportAttention(same, healthy, [])
  await host.bridge.reportAttention([...same, card(blank)], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(3)
})

it('撤销目录到重新扫描之间只刷新窗口，其他来源和读取失败的旧卡不丢', async () => {
  const { host, a, b, c, extra, card } = await reviewHost()
  const ask = JSON.stringify({ timestamp: Date.now(), type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: 'ask' }] } }) + '\n'
  for (const path of [a, b]) await writeFile(path, ask)
  await writeFile(c, JSON.stringify({ timestamp: Date.now(), type: 'turn.failed' }) + '\n')
  let gate: Promise<void> | undefined
  let fail = false
  const { reports, first } = observeAttention(host.bridge.reportAttention)
  const bridge = { ...host.bridge, chat: undefined, processes: async () => null, usage: async () => null,
    files: async () => { await gate; return host.bridge.files() },
    read: (path: string, offset: number, max: number) => path === a && fail ? Promise.resolve(null) : host.bridge.read(path, offset, max),
    reportAttention: reports }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const stop = startMonitor(() => {})
  onTestFinished(() => { stop(); vi.unstubAllGlobals() })
  expect(await first).toBe(true)
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2 · 关注 1')
  fail = true
  await appendFile(a, '{}\n')
  host.window.webContents.send('monitor:changed', undefined)
  await vi.waitFor(() => expect(reports.mock.lastCall?.[2]).toContain(card(a).sessionId), { timeout: 4000 })
  const barrier = Promise.withResolvers<void>()
  gate = barrier.promise
  const count = reports.mock.calls.length
  try {
    await host.bridge.settings!.removeCodexHome(extra)
    expect(reports).toHaveBeenCalledTimes(count)
    expect(await host.invoke('monitor:attention', [], healthy, { codex: [], claude: [], antigravity: [] })).toBe(false)
    expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2')
  } finally { barrier.resolve() }
  await vi.waitFor(() => expect(reports.mock.calls.length).toBeGreaterThan(count))
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2')
  expect(host.notify).not.toHaveBeenCalled()
})

it('主进程来源目录缺失时，即使渲染层上报正常也保留旧卡', async () => {
  const { host, a, card } = await reviewHost()
  await host.bridge.files()
  await host.bridge.reportAttention([card(a)], healthy, [])
  await rename(join(a, '../..'), join(a, '../../..', 'removed'))
  await host.bridge.files()
  await host.bridge.reportAttention([], healthy, [])
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
})

it('图标左键打开唯一原生卡时复用跳回和失败定位', async () => {
  const jump = vi.fn(async () => ({ ok: false as const, reason: 'missing-window' as const })), focus = vi.fn()
  const tray = new MonitorTray('/icon', vi.fn(), focus, vi.fn(), vi.fn(), jump)
  const issue = { source: 'claude', sessionId: 'claude:/a', project: '', kind: 'approval', nativeKind: 'plan',
    question: '', at: Date.now(), issueId: 'approval:p' } as const
  tray.update([issue], healthy, [issue.sessionId])
  mock.instances[0]!.handlers.click!()
  expect(jump).toHaveBeenCalledExactlyOnceWith(issue.sessionId, issue.issueId)
  await vi.waitFor(() => expect(focus).toHaveBeenCalledExactlyOnceWith({ ...issue, openFailed: true }))
  tray.dispose()
})

it('拒绝非数组或超量提醒整批，超长题干先按字符串长度拦截', async () => {
  const { host, a, card } = await reviewHost()
  const issue = card(a), discovered = new Map([[a, { product: 'claude' }]])
  await host.bridge.files()
  await host.bridge.reportAttention([issue], healthy, [])
  for (const bad of [null, Array(4097).fill(issue)]) {
    expect(validateTrayIssues(bad, discovered)).toBeUndefined()
    expect(await host.invoke('monitor:attention', bad, healthy, { codex: [], claude: [], antigravity: [] })).toBe(false)
    expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1')
  }
  const long = '🙂'.repeat(61)
  const from = vi.spyOn(Array, 'from')
  try {
    expect(validateTrayIssues([{ ...issue, question: long }], discovered)).toEqual([])
    expect(from).not.toHaveBeenCalledWith(long)
  } finally { from.mockRestore() }
})

it.each(['', '题'.repeat(55)])('菜单同名条目保留卡片的会话短编号：%s', question => {
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  const cards = ['11111111', '22222222'].map((short, i) => ({ source: 'codex', kind: 'approval', nativeKind: 'plan', project: '演示',
    issueId: 'approval:a', sessionId: 'codex:/rollout-aaaaaaaa-1111-2222-3333-0123' + short + '.jsonl',
    at: Date.now(), question: question && question + i }) as const)
  const rows = [...cards, { ...cards[0]!, issueId: 'approval:b' }]
  tray.update(rows, healthy, cards.map(card => card.sessionId))
  const bar = mock.instances[0]!
  bar.handlers['right-click']!()
  const labels = bar.menu!.map(item => item.label).filter(label => label?.startsWith('Codex')) as string[]
  expect(new Set(labels).size).toBe(3)
  for (const [i, label] of labels.entries()) {
    expect(label).toContain(i === 2 ? '22222222' : '11111111')
    expect(Array.from(label).length).toBeLessThanOrEqual(40)
  }
  tray.dispose()
})

it('没有后续 IPC 时读取失败的有时标卡仍按 24 小时到期，无时标卡保留', () => {
  vi.useFakeTimers()
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  try {
    const a = { source: 'claude', kind: 'approval', nativeKind: 'plan', project: '', sessionId: 'claude:/a',
      issueId: 'approval:a', at: Date.now() - 86_400_000 + 5, question: '' } as const
    const b = { ...a, issueId: 'approval:b', timeRecorded: false as const }
    tray.update([a, b], healthy, [a.sessionId])
    tray.update([], healthy, [a.sessionId], [], new Set([a.sessionId]))
    vi.advanceTimersByTime(5)
    expect(mock.instances[0]?.title).toBe('等你处理 · 2')
    vi.advanceTimersByTime(1)
    expect(mock.instances[0]?.title).toBe('等你处理 · 1')
  } finally { tray.dispose(); vi.useRealTimers() }
})


it('目录可读但剩余日志全部检查失败时，仅保留失败会话的卡', async () => {
  const { host, a, b } = await reviewHost()
  const ask = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: '无时标' }] } }) + '\n'
  for (const path of [a, b]) await writeFile(path, ask)
  let wake = () => {}
  const { reports, first } = observeAttention(host.bridge.reportAttention)
  const bridge = { ...host.bridge, chat: undefined, processes: async () => null, usage: async () => null,
    subscribe(listener: () => void) { wake = listener; return () => {} }, reportAttention: reports }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  let snapshot: MonitorSnapshot = { running: 0, sessions: [] }
  const stop = startMonitor(value => { snapshot = value })
  onTestFinished(() => { stop(); vi.unstubAllGlobals() })
  expect(await first).toBe(true)
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2')
  expect(reports.mock.lastCall?.[0]).toMatchObject([{ timeRecorded: false }, { timeRecorded: false }])
  await rm(b)
  await rename(a, a + '.saved')
  await symlink(a, a)
  wake()
  await vi.waitFor(() => expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1'))
  expect(snapshot.sessions.filter(session => session.agent === 'claude').map(session => session.id)).toEqual(['claude:' + a])
  expect(reports.mock.lastCall?.[2]).toEqual(['claude:' + a])
  expect(host.notify).not.toHaveBeenCalled()
})

it('会话离开清单再出现时，新卡当轮通知一次', async () => {
  const { host, a, card } = await reviewHost()
  await host.bridge.files()
  const old = card(a)
  await host.bridge.reportAttention([old], healthy, [])
  await rename(a, a + '.saved')
  await host.bridge.files()
  await host.bridge.reportAttention([], healthy, [])
  expect(host.title).toHaveBeenLastCalledWith('')
  await rename(a + '.saved', a)
  await host.bridge.files()
  const next = [old, { ...card(a, '返回后'), question: '返回后的新卡' }]
  await host.bridge.reportAttention(next, healthy, [])
  await host.bridge.reportAttention(next, healthy, [])
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '返回后的新卡' }))
})

it('新增和重选 Codex 目录只静默该目录已有卡，同轮其他目录的新会话照常提醒', async () => {
  const { host, extra, c, card } = await reviewHost()
  const added = join(extra, '..', 'selected')
  const folder = join(added, 'sessions/2026/12/06')
  const path = join(folder, 'rollout-existing.jsonl')
  const delayed = join(folder, 'rollout-unreadable.jsonl')
  const issue = (file: string, id: string) => ({ ...card(c, id), sessionId: 'codex:' + file, question: id })
  await host.bridge.files()
  await host.bridge.reportAttention([], healthy, [])
  for (const phase of ['新增', '重选']) {
    if (phase === '重选') await rename(join(added, 'sessions'), join(added, 'old'))
    await mkdir(folder, { recursive: true })
    await writeFile(path, '{}\n')
    await writeFile(delayed, '{}\n')
    host.chooseRoot.mockResolvedValue({ canceled: false, filePaths: [added] })
    await host.bridge.settings!.addCodexHome()
    const peer = join(c, '..', 'rollout-' + phase + '.jsonl')
    await writeFile(peer, '{}\n')
    await host.bridge.files()
    const sibling = issue(peer, phase), existing = issue(path, '已有')
    const late = issue(delayed, '恢复读到的旧卡')
    host.notify.mockClear()
    await host.bridge.reportAttention([existing, sibling], healthy, [late.sessionId])
    expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: phase }))
    await host.bridge.reportAttention([existing, sibling, late], healthy, [])
    expect(host.notify).toHaveBeenCalledOnce()
    const next = issue(path, '随后新增')
    await host.bridge.reportAttention([existing, sibling, late, next], healthy, [])
    expect(host.notify).toHaveBeenCalledTimes(2)
  }
})

it('全部等待项和前 30 个出错项分别列出，剩余出错项可打开监控台', () => {
  const open = vi.fn()
  const tray = new MonitorTray('/icon', open, vi.fn(), vi.fn())
  onTestFinished(() => tray.dispose())
  const base = { source: 'codex', kind: 'approval', project: '', sessionId: 'codex:/a', at: Date.now() } as const
  const native = Array.from({ length: 32 }, (_, i) => ({ ...base, nativeKind: 'plan' as const, question: '计划' + i, issueId: 'approval:' + i }))
  const other = Array.from({ length: 35 }, (_, i) => ({ ...base, kind: i < 33 ? 'error' as const : 'approval' as const, issueId: 'other:' + i }))
  tray.update([...native, ...other], healthy, [base.sessionId])
  const bar = mock.instances[0]!
  bar.handlers['right-click']!()
  expect(bar.title).toBe('等你处理 · 34 · 关注 33')
  expect(bar.menu!.filter(item => item.label?.includes(' · 计划'))).toHaveLength(32)
  expect(bar.menu!.filter(item => item.label?.includes(' · 等你处理'))).toHaveLength(2)
  expect(bar.menu!.filter(item => item.label?.includes(' · 出错'))).toHaveLength(30)
  bar.menu!.find(item => item.label === '还有 3 项，打开监控台查看')!.click!()
  expect(open).toHaveBeenCalledOnce()
})

it('自然题干与补短编号后的菜单文字相同，最终每项仍可唯一定位', async () => {
  const jump = vi.fn(async () => ({ ok: true as const }))
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn(), vi.fn(), jump)
  onTestFinished(() => tray.dispose())
  const cards = ['确认吗', '确认吗', '确认吗 · 00000001'].map((question, i) => ({
    source: 'codex', kind: 'approval', project: '项目', question, nativeKind: 'question', issueId: 'approval:p',
    sessionId: 'codex:/rollout-aaaaaaaa-1111-2222-3333-00000000000' + (i + 1), at: Date.now(),
  }) as const)
  tray.update(cards, healthy, cards.map(card => card.sessionId))
  const bar = mock.instances[0]!
  bar.handlers['right-click']!()
  const rows = bar.menu!.filter(item => item.label?.startsWith('Codex'))
  expect(new Set(rows.map(row => row.label)).size).toBe(3)
  for (const [i, row] of rows.entries()) {
    expect(Array.from(row.label!).length).toBeLessThanOrEqual(40)
    if (i < 2) expect(row.label).toContain(cards[i]!.sessionId.slice(-8))
    await row.click!()
    expect(jump).toHaveBeenLastCalledWith(cards[i]!.sessionId, cards[i]!.issueId)
  }
})

it('额度通知按分组、窗口、重置时间和原因去重，点击打开监控台', () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const at = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute).getTime()
  vi.setSystemTime(at(1, 10))
  const open = vi.fn()
  const tray = new MonitorTray('/synthetic.png', open, vi.fn(), vi.fn())
  const forecast = { observedAt: Date.now(), agent: 'codex', kind: 'short', window: 'week', left: 25, runsOutAt: at(3, 13, 50), resetsAt: at(4, 9) } as const
  const low = { observedAt: Date.now(), agent: 'antigravity', group: 'Gemini', window: '5h', kind: 'low', exhausted: false, left: 8, resetsAt: at(1, 14, 30) } as const
  const weeklyLow = { observedAt: Date.now(), agent: 'codex', kind: 'low', exhausted: false, window: 'week', left: 6, resetsAt: forecast.resetsAt } as const
  tray.reportUsageAlerts([forecast, low])
  tray.reportUsageAlerts([])
  tray.reportUsageAlerts([{ ...forecast, left: 6 }, weeklyLow, low])
  tray.reportUsageAlerts([{ ...low, group: 'Claude/GPT' }, { ...low, resetsAt: at(2, 9) }])
  tray.reportUsageAlerts([low])
  tray.reportUsageAlerts([{ ...forecast, agent: 'antigravity', group: 'Claude/GPT' },
    { ...forecast, window: '5h', runsOutAt: at(1, 13, 50), resetsAt: at(1, 14, 30) },
    { observedAt: Date.now(), agent: 'codex', window: '5h', kind: 'low', exhausted: true, left: 0, resetsAt: low.resetsAt }])
  expect(mock.notifications).toEqual([
    { title: 'Codex 额度可能提前用完', body: '本周预计周四 13:50 用完，周五 09:00 重置' },
    { title: 'Antigravity 额度只剩 8%', body: 'Gemini 5 小时额度，14:30 重置' },
    { title: 'Codex 额度只剩 6%', body: '本周额度，周五 09:00 重置' },
    { title: 'Antigravity 额度只剩 8%', body: 'Claude/GPT 5 小时额度，14:30 重置' },
    { title: 'Antigravity 额度只剩 8%', body: 'Gemini 5 小时额度，明天 09:00 重置' },
    { title: 'Antigravity 额度可能提前用完', body: 'Claude/GPT 本周预计周四 13:50 用完，周五 09:00 重置' },
    { title: 'Codex 额度可能提前用完', body: '5 小时额度预计 13:50 用完，14:30 重置' },
    { title: 'Codex 额度已用完', body: '5 小时额度，14:30 重置' },
  ])
  mock.noticeClicks[0]!()
  expect(open).toHaveBeenCalledOnce()
})

it.each([
  { agent: 'codex' }, { agent: 'claude' }, { agent: 'antigravity', group: 'Gemini' }, { agent: 'antigravity', group: 'Claude/GPT' }, { agent: 'antigravity' },
] as const)('先快用完、后用完各提醒一次，直接用完只提醒一次，读数回升不再报：%o', who => {
  for (const resetsAt of [Date.now() + 3_600_000, undefined]) for (const window of ['5h', 'week'] as const) {
    const cell = { ...who, window, kind: 'low', observedAt: Date.now(), ...(resetsAt && { resetsAt }) } as const
    const low = { ...cell, exhausted: false, left: 8 }, out = { ...cell, exhausted: true, left: 0 }, back = { ...cell, exhausted: false, left: 0 }
    const titles = (...batches: (typeof low | typeof out)[]) => {
      mock.notifications.length = 0
      const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
      for (const item of batches) tray.reportUsageAlerts([item])
      return mock.notifications.map(notice => notice.title.replace(/^.*(?=额度)/u, ''))
    }
    expect(titles(low, low, out, out, back, low)).toEqual(['额度只剩 8%', '额度已用完'])
    expect(titles(out, out, back, out)).toEqual(['额度已用完'])
  }
})

it('额度 IPC 只发变更，整批校验，遵守来源和静音开关，断更要等新鲜数据恢复才再报', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-usage-alerts-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const report = host.bridge.reportUsageAlerts
  const invoke = (...args: unknown[]) => host.handlers.get('monitor:usage-alerts')!(host.event, ...args)
  const now = Date.now()
  const stale = { kind: 'stale', staleSince: now - 35 * 60_000 } as const
  const low = { observedAt: Date.now(), kind: 'low', exhausted: false, agent: 'codex', window: '5h', left: 8, resetsAt: now + 60_000 } as const
  const short = { observedAt: Date.now(), kind: 'short', agent: 'codex', window: '5h', left: 8, resetsAt: low.resetsAt, runsOutAt: now + 30_000 } as const
  await writeWidgetQuota(home, stale.staleSince)
  expect(await report('withdraw-stale')).toBe(true)
  expect(await report([stale])).toBe(true)
  await host.bridge.usage()
  expect(host.notify).not.toHaveBeenCalled()
  for (const bad of [null, { ...low, title: '文字' }, { ...low, group: 'Gemini' }, { ...low, agent: 'other' },
    { ...low, group: '其他', agent: 'antigravity' }, { ...low, window: 'day' }, { ...low, left: 1.5 },
    { ...low, left: 10 }, { ...low, left: -1 }, { ...low, resetsAt: '明天' }, { ...low, resetsAt: Infinity },
    { ...short, runsOutAt: undefined }, { ...short, runsOutAt: low.resetsAt }, { ...short, exhausted: false }, { ...stale, staleSince: now }]) {
    expect(invoke([low, bad])).toBe(false)
  }
  expect(invoke([{ ...stale, staleSince: now }])).toBe(false)
  expect(invoke([{ ...low, runsOutAt: now + 1 }])).toBe(false)
  expect(invoke([{ ...low, exhausted: true }])).toBe(false)
  expect(invoke([{ ...low, exhausted: undefined }])).toBe(false)
  expect(invoke([{ ...low, exhausted: 1 }])).toBe(false)
  expect(invoke(Array(21).fill(low))).toBe(false)
  expect(invoke([], '多余参数')).toBe(false)
  expect(host.notify).not.toHaveBeenCalled()
  await report([])
  await Promise.all([report([stale]), report([{ ...stale }])])
  await report([{ ...stale }])
  await host.bridge.usage()
  expect(host.invoke.mock.calls.filter(([channel]) => channel === 'monitor:usage-alerts')).toHaveLength(4)
  expect(host.notify.mock.calls).toEqual([[{ title: '额度数据 35 分钟没更新', body: '请确认 CodexBar 在运行' }]])
  await report([{ ...stale, staleSince: stale.staleSince - 60_000 }])
  await host.bridge.usage()
  expect(host.notify).toHaveBeenCalledTimes(1)
  await report([])
  await report([stale])
  host.codexBarRun.mockRejectedValueOnce(Object.assign(new Error('没有匹配进程'), { code: 1 }))
    .mockRejectedValueOnce(new Error('打开失败'))
  await host.bridge.usage()
  await vi.waitFor(() => expect(host.codexBarRun.mock.lastCall).toEqual(['/usr/bin/open', ['-g', '-b', 'com.steipete.codexbar'], { timeout: 10_000 }]))
  expect(host.notify).toHaveBeenCalledTimes(1)
  await writeWidgetQuota(home, now)
  await host.bridge.usage()
  await report([])
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 35 * 60_000)
  try {
    await report([{ kind: 'stale', staleSince: now }])
    await host.bridge.usage()
  } finally { clock.mockRestore() }
  expect(host.notify).toHaveBeenCalledTimes(2)
  await host.bridge.settings!.set('codex', false)
  await report([low])
  await host.bridge.settings!.setOption('quota', false)
  await report([{ ...low, agent: 'claude' }])
  await report([stale])
  expect(host.notify).toHaveBeenCalledTimes(2)
  await host.bridge.settings!.setOption('quota', true)
  await host.bridge.settings!.set('codex', true)
  host.window.hide()
  await report([low])
  expect(host.notify.mock.lastCall?.[0].title).toBe('Codex 额度只剩 8%')
  host.notifications.at(-1)!.emit('click')
  expect(host.window.hidden).toBe(false)
})

it('缺少重置时间的低额提醒经 IPC 去重，正文省略时间，提前用完必须带重置时间', async () => {
  const home = await mkdtemp(join(tmpdir(), 'monitor-usage-no-reset-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const low = { observedAt: Date.now(), kind: 'low', exhausted: false, agent: 'codex', window: '5h', left: 8 } as const
  expect(await host.bridge.reportUsageAlerts([low])).toBe(true)
  await host.bridge.reportUsageAlerts([{ ...low, left: 6 }])
  await host.bridge.reportUsageAlerts([{ ...low, agent: 'antigravity', left: 0 }])
  await host.bridge.reportUsageAlerts([{ ...low, agent: 'antigravity', window: 'week', group: 'Gemini', left: 0, exhausted: true }])
  expect(host.notify.mock.calls.map(([options]) => options)).toEqual([
    { title: 'Codex 额度只剩 8%', body: '5 小时额度' },
    { title: 'Antigravity 额度只剩不到 1%', body: '5 小时额度' },
    { title: 'Antigravity 额度已用完', body: 'Gemini 本周额度' },
  ])
  const model = { ...low, agent: 'antigravity', window: 'week', label: '模型甲' } as const
  expect(await host.bridge.reportUsageAlerts([model])).toBe(true)
  expect(host.notify.mock.lastCall?.[0].body).toBe('模型甲 本周额度')
  const short = { observedAt: Date.now(), kind: 'short', agent: 'antigravity', window: 'week', label: '模型乙', left: 20,
    runsOutAt: Date.now() + 60_000, resetsAt: Date.now() + 3_600_000 } as const
  expect(await host.bridge.reportUsageAlerts([short])).toBe(true)
  expect(host.notify.mock.lastCall?.[0].body).toMatch(/^模型乙 本周预计/u)
  const invoke = host.handlers.get('monitor:usage-alerts')!
  for (const invalid of [{ ...low, resetsAt: null }, { ...model, label: 42 }, { ...model, label: 'x'.repeat(49) },
    { ...model, label: '模型\n名' }, { ...model, group: 'Gemini' }, { ...model, agent: 'codex' },
    { kind: 'short', agent: 'codex', window: '5h', left: 8, runsOutAt: Date.now() + 60_000 }]) {
    expect(invoke(host.event, [invalid])).toBe(false)
  }
})

it.each([
  ['后台派活', { source: 'exec' }, false, false],
  ['后台入口后写', { originator: 'codex_exec' }, true, false],
  ['桌面', { originator: 'Codex Desktop' }, false, true],
  ['交互终端入口后写', { source: 'cli' }, true, true],
] as const)('Codex 选择题保留对话记录，按实际入口决定卡片、运行数和托盘通知：%s', async (_, meta, late, interactive) => {
  vi.useFakeTimers()
  const path = '/worker/sessions/rollout.jsonl'
  const id = 'codex:' + path
  const row = (type: string, payload: object) => JSON.stringify({ type, timestamp: Date.now(), payload }) + '\n'
  const header = row('session_meta', { id: 'thread', ...meta })
  let body = (late ? '' : header) + row('event_msg', { type: 'task_started' })
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  let wake = () => {}
  const report = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async (items, health, failed, pending) => {
    tray.update(items, health, [id], [], new Set(failed), new Set(pending))
    return true
  })
  const bridge: MonitorBridge = {
    files: async () => [{ path, product: 'codex', identity: path, size: Buffer.byteLength(body), stamp: String(body.length) }],
    read: async (_path, offset, max) => {
      const bytes = Buffer.from(body).subarray(offset, offset + max)
      return { data: bytes, bytes: bytes.length, size: Buffer.byteLength(body), version: String(body.length) }
    },
    usage: async () => null, readText: async () => null, health: async () => healthy, reportAttention: report,
    subscribe(listener) { wake = listener; return () => {} },
  }
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  let latest: MonitorSnapshot = { running: 0, sessions: [] }
  const stop = startMonitor(snapshot => { latest = snapshot })
  const poll = async () => { wake(); await vi.advanceTimersByTimeAsync(0) }
  try {
    window.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: [id] }))
    await poll()
    for (const [call_id, name] of [['sync', 'request_user_input'], ['async', 'request_user_input_async']]) {
      body += row('response_item', { type: 'function_call', name, call_id, arguments: JSON.stringify({ questions: [{ question: call_id + ' 发布到哪里？' }] }) })
    }
    body += row('response_item', { type: 'function_call_output', call_id: 'async', output: '{"accepted":true}' })
    await poll()
    if (late) {
      expect(latest.sessions[0]?.attentions).toHaveLength(2)
      expect(report.mock.lastCall?.[0]).toEqual([])
      expect(mock.notifications).toHaveLength(0)
      body += header
      await poll()
    }
    expect(latest.sessions[0]?.attentions?.length ?? 0).toBe(interactive ? 2 : 0)
    expect(latest.running).toBe(interactive ? 0 : 1)
    expect(report.mock.lastCall?.[0]).toHaveLength(interactive ? 2 : 0)
    expect(mock.instances[0]?.title).toBe(interactive ? '等你处理 · 2' : '')
    const noticesBeforeEnd = interactive && !late ? 2 : 0
    expect(mock.notifications).toHaveLength(noticesBeforeEnd)
    body += row('event_msg', { type: 'agent_message', message: '发布到哪里？' })
    body += row('event_msg', { type: 'task_complete' })
    await poll()
    expect(latest.running).toBe(0)
    expect(mock.instances[0]?.title).toBe(interactive ? '等你处理 · 1' : '')
    const offset = Buffer.byteLength(body.split('\n').slice(0, late ? 2 : 3).join('\n') + '\n')
    expect(report.mock.lastCall?.[0].map(item => item.issueId)).toEqual(interactive ? [`approval:${path}:question:byte:${offset}:0`] : [])
    expect(mock.notifications).toHaveLength(noticesBeforeEnd)
    expect(latest.conversations?.[id]?.messages.at(-1)?.text).toBe('发布到哪里？')
    const calls = latest.conversations?.[id]?.messages.filter(message => message.kind === 'call')
    expect(calls?.map(message => message.text)).toEqual([expect.stringContaining('sync 发布到哪里？'), expect.stringContaining('async 发布到哪里？')])
    body += row('event_msg', { type: 'error', message: '执行失败' })
    await poll()
    expect(report.mock.lastCall?.[0]).toContainEqual(expect.objectContaining({ kind: 'error' }))
    expect(mock.notifications).toHaveLength(noticesBeforeEnd + 1)
  } finally { stop(); tray.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it('额度重置时间只比上次通知晚超过半小时才重报，原重置点前缺时间仍沿用同一周期', () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const now = Date.now()
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  const cell = { observedAt: Date.now(), agent: 'codex', window: '5h', kind: 'low', exhausted: false, left: 2 } as const
  const reset = now + 60_000
  const low = (resetsAt?: number) => tray.reportUsageAlerts([{ ...cell, ...(resetsAt !== undefined && { resetsAt }) }])
  low()
  low(reset)
  low(reset + 4000)
  vi.setSystemTime(reset - 1)
  low(reset + 5000)
  low(reset + 30 * 60_000)
  low()
  expect(mock.notifications).toHaveLength(1)
  low(reset + 30 * 60_000 + 1)
  low(reset + 10_000)
  low()
  expect(mock.notifications).toHaveLength(2)
})

it('设置写入成功后重报相同额度，重新打开提醒或来源时只补一次', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-settings-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const settings = host.bridge.settings!
  const low = { observedAt: Date.now(), agent: 'codex', kind: 'low', exhausted: false, window: 'week', left: 5 } as const
  const send = () => host.bridge.reportUsageAlerts([low])
  await settings.setOption('quota', false)
  await send()
  await settings.set('codex', false)
  await settings.setOption('quota', true)
  await send()
  expect(host.notify).not.toHaveBeenCalled()
  await settings.set('codex', true)
  await send()
  expect(host.notify).toHaveBeenCalledTimes(1)
  const count = () => host.invoke.mock.calls.filter(([channel]) => channel === 'monitor:usage-alerts').length
  const before = count()
  await settings.get()
  await send()
  expect(count()).toBe(before)
  await settings.addCodexHome()
  await send()
  await settings.removeCodexHome('/unused')
  await send()
  expect(count()).toBe(before + 2)
  expect(host.notify).toHaveBeenCalledTimes(1)

  const stale = [{ kind: 'stale', staleSince: Date.now() - 35 * 60_000 }] as const
  await writeWidgetQuota(home, stale[0].staleSince)
  await settings.setOption('quota', false)
  await host.bridge.reportUsageAlerts(stale)
  await host.bridge.usage()
  await settings.setOption('quota', true)
  await host.bridge.reportUsageAlerts(stale)
  await host.bridge.usage()
  expect(host.notify).toHaveBeenCalledTimes(2)
})

it('IPC 投递跳过途中到期的额度和预测，同批有效提醒照发', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-delivery-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const now = Date.now()
  const low = { observedAt: Date.now(), agent: 'codex', kind: 'low', exhausted: false, window: 'week', left: 5 } as const
  const short = { observedAt: Date.now(), agent: 'claude', kind: 'short', window: 'week', left: 5, resetsAt: now + 60_000, runsOutAt: now - 1 } as const
  expect(await host.bridge.reportUsageAlerts([{ ...low, resetsAt: now - 1 }, short, { ...low, resetsAt: now + 60_000 }])).toBe(true)
  expect(host.notify.mock.calls.map(([notice]) => notice.title)).toEqual(['Codex 额度只剩 5%'])
  expect(await host.bridge.reportUsageAlerts([{ ...short, runsOutAt: now + 10_000 }])).toBe(true)
  expect(host.notify).toHaveBeenCalledTimes(2)
})

it('额度 IPC 可接收五组两个窗口各两种提醒的完整批次', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-full-batch-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const now = Date.now()
  const scopes = [{ agent: 'codex' }, { agent: 'claude' }, { agent: 'antigravity' },
    { agent: 'antigravity', group: 'Gemini' }, { agent: 'antigravity', group: 'Claude/GPT' }] as const
  const batch = scopes.flatMap(scope => (['5h', 'week'] as const).flatMap(window => {
    const cell = { ...scope, observedAt: now, window, left: 5, resetsAt: now + 60_000 }
    return [{ ...cell, kind: 'low', exhausted: false }, { ...cell, kind: 'short', runsOutAt: now + 30_000 }] as const
  }))
  expect(await host.bridge.reportUsageAlerts(batch)).toBe(true)
  expect(host.notify).toHaveBeenCalledTimes(20)
})


it('Codex 跳读后仍无会话头，窗口和托盘都收到选择题', async () => {
  vi.useFakeTimers()
  const path = '/missing-header'
  let body = Buffer.alloc(0)
  let wake = () => {}
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  const bridge: MonitorBridge = {
    files: async () => body.length ? [{ path, identity: path, stamp: '1', size: body.length, product: 'codex' }] : [],
    read: async (_, offset, max) => {
      const bytes = body.subarray(offset, offset + max)
      return { data: bytes, bytes: bytes.length, version: '1', size: body.length }
    },
    readText: async () => null, health: async () => healthy, usage: async () => null,
    subscribe(listener) { wake = listener; return () => {} },
    reportAttention: async (items, health, failed) => {
      tray.update(items, health, ['codex:' + path], [], new Set(failed))
      return true
    },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  let latest: MonitorSnapshot | undefined
  const stop = startMonitor(snapshot => { latest = snapshot })
  try {
    await vi.advanceTimersByTimeAsync(0)
    body = Buffer.from('{}\n' + '{}'.padEnd(MONITOR_READ_MAX) + '\n' + JSON.stringify({
      type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'ask' },
    }) + '\n')
    wake()
    await vi.advanceTimersByTimeAsync(0)
    expect(latest?.sessions[0]?.attention?.callId).toBe('ask')
    expect(mock.notifications).toEqual([expect.objectContaining({ title: 'Codex在等你选择' })])
  } finally { stop(); tray.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it.each([['5h', 5], ['week', 168]] as const)('无重置时间的 %s 低额提醒穿过相同批次缓存，每超过一个窗口再发一次', async (window, hours) => {
  const home = await mkdtemp(join(tmpdir(), 'usage-window-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const clock = vi.spyOn(Date, 'now')
  onTestFinished(() => clock.mockRestore())
  const start = Date.now(), duration = hours * 3_600_000
  const low = { observedAt: Date.now(), agent: 'codex', kind: 'low', exhausted: false, window, left: 5 } as const
  const send = (elapsed: number, sampled: number, left = 5) => {
    clock.mockReturnValue(start + elapsed)
    return host.bridge.reportUsageAlerts([{ ...low, left, observedAt: start + sampled }])
  }
  await send(0, 0, 6)
  await send(duration, 0)
  expect(host.notify).toHaveBeenCalledTimes(1)
  await send(duration + 1, duration + 1)
  await send(2 * duration + 1, duration + 1)
  expect(host.notify).toHaveBeenCalledTimes(2)
  await send(2 * duration + 2, 2 * duration + 2)
  expect(host.notify).toHaveBeenCalledTimes(3)
})

it.each([['5h', 5], ['week', 168]] as const)('首次补齐 %s 重置时间，以上次实际提醒是否落在本周期含半小时容差内去重', (window, hours) => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const start = Date.now()
  const duration = hours * 3_600_000
  for (const delta of [0, 1]) {
    const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
    vi.setSystemTime(start)
    const low = { observedAt: start, agent: 'codex', kind: 'low', exhausted: false, window, left: 2 } as const
    mock.notifications.length = 0
    tray.reportUsageAlerts([low])
    vi.setSystemTime(start + duration)
    tray.reportUsageAlerts([low])
    const resetsAt = start + duration + 30 * 60_000 + delta
    tray.reportUsageAlerts([{ ...low, observedAt: Date.now(), resetsAt }])
    tray.reportUsageAlerts([{ ...low, observedAt: Date.now(), resetsAt }])
    expect(mock.notifications).toHaveLength(delta === 0 ? 1 : 2)
    tray.dispose()
  }
})


it.each(['exec', 'cli', '宽限到期', '启动前已有'] as const)('晚到的入口同时约束托盘的回合末提问，%s 时重判', async entry => {
  vi.useFakeTimers()
  const start = Date.now()
  const path = '/late', id = 'codex:' + path
  let body = ''
  const row = (type: string, payload: object) => JSON.stringify({ type, timestamp: start, payload }) + '\n'
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  let wake = () => {}
  const reports = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async (items, health, failed, pending) => {
    tray.update(items, health, [id], [], new Set(failed), new Set(pending))
    return true
  })
  const bridge: MonitorBridge = {
    files: async () => body ? [{ path, product: 'codex', identity: path, size: Buffer.byteLength(body), stamp: String(body.length) }] : [],
    read: async (_, offset, max) => {
      const bytes = Buffer.from(body).subarray(offset, offset + max)
      return { data: bytes, bytes: bytes.length, size: Buffer.byteLength(body), version: String(body.length) }
    },
    usage: async () => null, readText: async () => null, health: async () => healthy, reportAttention: reports,
    subscribe(listener) { wake = listener; return () => {} },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  let latest: MonitorSnapshot | undefined
  const question = row('event_msg', { type: 'agent_message', message: '发布到哪里？' }) + row('event_msg', { type: 'task_complete' })
  if (entry === '启动前已有') body = question
  const stop = startMonitor(s => { latest = s })
  const poll = async () => { wake(); await vi.advanceTimersByTimeAsync(0) }
  try {
    await poll()
    body = question
    await poll()
    expect(latest?.sessions[0]?.decisionMessage?.text).toBe('发布到哪里？')
    expect(reports.mock.lastCall?.[0]).toEqual([])
    expect(mock.notifications).toHaveLength(0)
    if (entry === '启动前已有') {
      vi.setSystemTime(start + 10000)
      await poll()
      expect(reports.mock.lastCall?.[0]).toHaveLength(1)
      body += row('session_meta', { id: 'thread', source: 'cli' })
      await poll()
      expect(mock.notifications).toHaveLength(0)
      return
    }
    if (entry === '宽限到期') {
      vi.setSystemTime(start + 9999)
      await poll()
      expect(reports.mock.lastCall?.[0]).toEqual([])
      vi.setSystemTime(start + 10000)
    } else body += row('session_meta', { id: 'thread', source: entry })
    await poll()
    expect(reports.mock.lastCall?.[0]).toHaveLength(entry === 'exec' ? 0 : 1)
    expect(mock.notifications).toHaveLength(entry === 'exec' ? 0 : 1)
    if (entry === 'cli') {
      body += row('session_meta', { id: 'thread', source: 'exec' }) + row('event_msg', { type: 'task_started' })
        + row('response_item', { type: 'function_call', name: 'request_user_input', call_id: '后台选择' })
      await poll()
      expect(reports.mock.lastCall?.[0]).toEqual([])
      expect(mock.notifications).toHaveLength(1)
      body += row('event_msg', { type: 'agent_message', message: '还要发布吗？' }) + row('event_msg', { type: 'task_complete' })
      await poll()
      expect(reports.mock.lastCall?.[0]).toHaveLength(1)
      expect(mock.notifications).toHaveLength(2)
    }
  } finally { stop(); tray.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it.each(['缺少会话头', '中段仍在追加'] as const)('首轮已有的选择题因%s延后，首次可上报时静默，后来的会话照常通知', async reason => {
  vi.useFakeTimers()
  const row = (type: string, payload: object) => JSON.stringify({ type, timestamp: Date.now(), payload }) + '\n'
  const ask = row('response_item', { type: 'function_call', name: 'request_user_input', call_id: 'ask' })
  const meta = row('session_meta', { id: 'thread', source: 'cli' })
  const block = '{}'.padEnd(MONITOR_READ_MAX - 1) + '\n'
  const bodies = new Map([['/old', Buffer.from(reason === '缺少会话头' ? ask : meta + block + block + ask)]])
  let growing = reason === '中段仍在追加'
  let wake = () => {}
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  const bridge: MonitorBridge = {
    files: async () => [...bodies].map(([path, body]) => ({ path, product: 'codex', identity: path, stamp: String(body.length), size: body.length })),
    read: async (path, offset, max) => {
      const body = bodies.get(path)!
      const bytes = body.subarray(offset, offset + max)
      const size = growing && offset === Buffer.byteLength(meta) ? body.length + 1 : body.length
      return { data: bytes, bytes: bytes.length, size, version: '1' }
    },
    usage: async () => null, readText: async () => null, health: async () => healthy,
    reportAttention: async (issues, health, failed, pending) => {
      tray.update(issues, health, [...bodies.keys()].map(path => 'codex:' + path), [], new Set(failed), new Set(pending))
      return true
    },
    subscribe(listener) { wake = listener; return () => {} },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  let latest: MonitorSnapshot | undefined
  const stop = startMonitor(snapshot => { latest = snapshot })
  const poll = async () => { wake(); await vi.advanceTimersByTimeAsync(0) }
  try {
    await poll()
    expect(latest?.sessions[0]?.awaitingCodexMeta).toBe(true)
    expect(latest?.health?.codex.status).toBe('ok')
    expect(mock.notifications).toHaveLength(0)
    growing = false
    vi.setSystemTime(Date.now() + 10_000)
    await poll()
    expect(mock.instances[0]?.title).toBe('等你处理 · 1')
    expect(mock.notifications).toHaveLength(0)
    bodies.set('/new', Buffer.from(ask))
    await poll()
    bodies.set('/new', Buffer.from(ask + meta))
    await poll()
    expect(mock.instances[0]?.title).toBe('等你处理 · 2')
    expect(mock.notifications).toHaveLength(1)
  } finally { stop(); tray.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it('低额读数丢失重置时间时，只提醒原重置时刻之后采集的新读数', async () => {
  const home = await mkdtemp(join(tmpdir(), 'usage-reset-lost-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(() => host.dispose())
  const start = Date.now(), resetsAt = start + 60_000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(start)
  onTestFinished(() => clock.mockRestore())
  const low = { observedAt: Date.now(), kind: 'low', agent: 'codex', left: 5, window: '5h', exhausted: false } as const
  const report = host.bridge.reportUsageAlerts
  await report([{ ...low, resetsAt }])
  clock.mockReturnValue(resetsAt - 1)
  await report([low])
  expect(host.notify).toHaveBeenCalledTimes(1)
  clock.mockReturnValue(resetsAt + 1)
  await report([low])
  await report([{ ...low, observedAt: resetsAt }])
  expect(host.notify).toHaveBeenCalledTimes(1)
  const next = { ...low, observedAt: resetsAt + 1 }
  await report([next])
  await report([next])
  expect(host.notify).toHaveBeenCalledTimes(2)
  clock.mockReturnValue(next.observedAt + 5 * 3_600_000 + 1)
  await report([next])
  expect(host.notify).toHaveBeenCalledTimes(2)
  await report([{ ...next, observedAt: Date.now() }])
  expect(host.notify).toHaveBeenCalledTimes(3)
})

it('入口待确认期间同会话的错误照常上报，首次能上报的选择题单独静默', async () => {
  const { host, c, card } = await reviewHost()
  const question = card(c)
  const error = { project: '', source: 'codex', kind: 'error', issueId: 'failed', sessionId: question.sessionId, at: Date.now() } as const
  await host.bridge.files()
  const report = host.bridge.reportAttention
  await report([], healthy, [], [question.sessionId])
  await report([error], healthy, [], [question.sessionId])
  expect(host.notify).toHaveBeenCalledTimes(1)
  await report([error, question], healthy, [])
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 1 · 关注 1')
  expect(host.notify).toHaveBeenCalledTimes(1)
})

it('复查发生在重置之后时，重置前采集的低额读数仍属旧周期', () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  onTestFinished(() => tray.dispose())
  const now = Date.now()
  const low = { kind: 'low', agent: 'codex', window: '5h', exhausted: false, left: 5, observedAt: now } as const
  const resetsAt = now + 60_000
  tray.reportUsageAlerts([{ ...low, resetsAt }])
  vi.setSystemTime(resetsAt + 1)
  tray.reportUsageAlerts([low])
  tray.reportUsageAlerts([{ ...low, observedAt: resetsAt }])
  expect(mock.notifications).toHaveLength(1)
  tray.reportUsageAlerts([{ ...low, observedAt: resetsAt + 1 }])
  expect(mock.notifications).toHaveLength(2)
})

it('额度预警采集时间包含八天前和一分钟后的边界', () => {
  const now = Date.now()
  const low = { kind: 'low', agent: 'codex', window: '5h', exhausted: false, left: 5 }
  const min = now - 8 * 86_400_000, max = now + 60_000
  for (const observedAt of [min, now, max]) expect(validUsageAlerts([{ ...low, observedAt }], now)).toBe(true)
  for (const observedAt of [undefined, '0', NaN, Infinity, min - 1, max + 1]) {
    expect(validUsageAlerts([{ ...low, observedAt }], now)).toBe(false)
  }
})

it.each([
  ['claude', '同回合', 3, 0], ['claude', '中段手动', 3, 1], ['claude', '超限', 21, 0],
  ['claude', '尾部手动', 21, 1], ['claude', '中段最后手动', 21, 1], ['codex', 'exec', 21, 0], ['codex', 'cli', 21, 1], ['codex', '核对期间收到回执', 21, 0],
] as const)('跳读的 %s 日志按实际回合通知：%s', async (product, mode, blocks, expected) => {
  vi.useFakeTimers()
  const now = Date.now()
  const log = (object: object) => JSON.stringify({ timestamp: now, ...object }) + '\n'
  const human = (content: string) => log({ type: 'user', message: { content } })
  const meta = (source: string) => log({ type: 'session_meta', payload: { id: 'thread', source } })
  const pad = '{}'.padEnd(99999) + '\n'
  const first = product === 'claude' ? human('Agent 自动化中台按规则「日报」把这件活派给你。') : meta('cli')
  const middle = product === 'codex' ? meta(mode === 'exec' ? 'exec' : 'cli') : mode === '中段手动' ? human('继续') : ''
  const tail = product === 'codex' ? log({ type: 'response_item', payload: { type: 'function_call', name: 'request_user_input', call_id: 'ask' } })
    : (mode === '尾部手动' ? human('继续') : '') + log({ type: 'assistant', uuid: 'ask', message: {
      stop_reason: 'end_turn', content: [{ type: 'text', text: '现在发布吗？' }] } })
  const beforeTail = mode === '中段最后手动' ? human('我来接手') + pad.repeat(16) : ''
  let bytes = Buffer.from(first + pad.repeat(16) + middle + pad.repeat(blocks * 10) + beforeTail + tail)
  let visible = false
  let wake = () => {}
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  const bridge: MonitorBridge = {
    files: async () => visible ? [{ path: '/one', product, identity: 'one', stamp: '1', size: bytes.length }] : [],
    read: async (_, offset, max) => {
      const part = bytes.subarray(offset, offset + max)
      return { data: part, bytes: part.length, size: bytes.length, version: String(bytes.length) }
    },
    readText: async () => null, usage: async () => null, health: async () => healthy,
    reportAttention: async (items, health, failed, pending) => {
      tray.update(items, health, [product + ':/one'], [], new Set(failed), new Set(pending))
      return true
    },
    subscribe(listener) { wake = listener; return () => {} },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  let latest: MonitorSnapshot | undefined
  const stop = startMonitor(s => { latest = s })
  const tick = async () => { wake(); await vi.advanceTimersByTimeAsync(0) }
  try {
    await tick()
    visible = true
    await tick()
    if (product === 'codex') {
      expect(latest?.sessions[0]?.attention?.callId).toBe('ask')
      expect.soft(mock.notifications).toHaveLength(0)
      if (mode === '核对期间收到回执') {
        bytes = Buffer.concat([bytes, Buffer.from(pad.repeat(31) + log({ type: 'response_item',
          payload: { type: 'function_call_output', call_id: 'ask', output: '已答复' } }))])
      }
      for (let i = 0; i < 24; i++) await tick()
      expect(latest?.sessions[0]?.attention?.callId).toBe(expected ? 'ask' : undefined)
    } else {
      const session = latest!.sessions[0]!
      expect(session.decisionMessage?.text).toBe('现在发布吗？')
      if (mode === '超限') expect(waitingQuestion(session, session.decisionMessage!)).toBe(true)
      for (let i = 0; i < 24 && latest?.sessions[0]?.claudeTurnUnconfirmed; i++) await tick()
    }
    expect(mock.notifications).toHaveLength(expected)
  } finally { stop(); tray.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it('投递额度预警时逐条排除刚过期的读数', () => {
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  onTestFinished(() => clock.mockRestore())
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  onTestFinished(() => tray.dispose())
  const low = { kind: 'low', agent: 'codex', window: '5h', exhausted: false, left: 8 } as const
  tray.reportUsageAlerts([{ ...low, observedAt: now - 30 * 60_000 - 1 },
    { kind: 'short', agent: 'codex', window: 'week', left: 8, runsOutAt: now + 30_000, resetsAt: now + 60_000, observedAt: now - 30 * 60_000 - 1 },
    { ...low, agent: 'claude', observedAt: now - 30 * 60_000 }])
  expect(mock.notifications).toHaveLength(1)
  expect(JSON.stringify(mock.notifications)).toContain('Claude')
})

it('5.18.3 主进程按已列出的 Claude 待确认会话延后首次问题基线', async () => {
  const { host, a, b, card } = await reviewHost()
  await host.bridge.files()
  await host.bridge.reportAttention([], healthy, [], [card(a).sessionId])
  const plan = { ...card(a, 'plan'), nativeKind: 'plan' as const }
  await host.bridge.reportAttention([plan], healthy, [], [card(a).sessionId])
  expect(host.notify).toHaveBeenCalledTimes(0)
  await host.bridge.reportAttention([plan, card(a)], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(0)
  await host.bridge.reportAttention([plan, card(a), card(b)], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(1)
})

it.each([['codex', false], ['claude', false], ['claude', true]] as const)('5.18.3 %s 归属待确认时暂缓问题，确认后仅新会话通知，原生题=%s', async (product, native) => {
  vi.useFakeTimers()
  const row = (value: object) => JSON.stringify({ timestamp: Date.now(), ...value }) + '\n'
  const head = product === 'codex' ? row({ type: 'session_meta', payload: { id: 'thread', source: 'cli' } })
    : row({ type: 'user', message: { content: '继续' } })
  const block = '{}'.padEnd(99_999) + '\n'
  const tail = product === 'codex' ? row({ type: 'event_msg', payload: { type: 'agent_message', message: '发布吗？' } })
    + row({ type: 'event_msg', payload: { type: 'task_complete' } })
    : row({ type: 'assistant', message: { stop_reason: 'end_turn', content: [native
      ? { type: 'tool_use', id: 'ask', name: 'AskUserQuestion' } : { type: 'text', text: '发布吗？' }] } })
  const body = Buffer.from(head + block.repeat(product === 'codex' ? 200 : 40) + tail)
  const paths = new Set(product === 'codex' ? [] : ['/old'])
  let growing = true
  let wake = () => {}
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  const report = vi.fn<NonNullable<MonitorBridge['reportAttention']>>(async (items, health, failed, pending) => {
    tray.update(items, health, [...paths].map(p => product + ':' + p), [], new Set(failed), new Set(pending))
    return true
  })
  const bridge: MonitorBridge = {
    files: async () => [...paths].map(path => ({ path, product, size: body.length, identity: path, stamp: '1' })),
    read: async (_, offset, max) => {
      const bytes = body.subarray(offset, offset + max)
      const append = growing && product === 'claude' && offset > 0 && offset < 300_000 && max > 1
      return { bytes: bytes.length, data: bytes, size: body.length + Number(append), version: '1' }
    },
    health: async () => healthy, readText: async () => null, usage: async () => null, reportAttention: report,
    subscribe(fn) { wake = fn; return () => {} },
  }
  vi.stubGlobal('dshDesktop', { generationMonitor: bridge })
  const stop = startMonitor(() => {})
  const tick = async () => { wake(); await vi.advanceTimersByTimeAsync(0) }
  try {
    await vi.advanceTimersByTimeAsync(0)
    if (product === 'codex') { paths.add('/new'); await tick() }
    expect.soft(report.mock.lastCall?.[0]).toEqual([])
    expect.soft(report.mock.lastCall?.[3]).toEqual([product + (product === 'codex' ? ':/new' : ':/old')])
    growing = false
    for (let i = 0; i < 20; i++) await tick()
    expect(report.mock.lastCall?.[0]).toHaveLength(1)
    expect(mock.notifications).toHaveLength(product === 'codex' ? 1 : 0)
  } finally { stop(); tray.dispose(); vi.unstubAllGlobals(); vi.useRealTimers() }
})

it.each([true, false])('首次核对时同会话只静默首次观测末尾之前的题，原生题=%s', async native => {
  const { host, a, card } = await reviewHost()
  const file = (await host.bridge.files()).find(file => file.path === a)!
  const id = card(a).sessionId
  await host.bridge.reportAttention([], healthy, [], [id])
  await appendFile(a, '{}\n')
  await host.bridge.files()
  const issue = (offset: number) => native ? { ...card(a), issueId: `approval:${file.identity}:question:byte:${offset}:0` }
    : { sessionId: id, source: 'claude' as const, project: '', kind: 'approval' as const, at: Date.now(),
      issueId: `${file.identity}:assistant:byte:${offset}:0` }
  await host.bridge.reportAttention([issue(0), issue(file.size)], healthy, [])
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(native
    ? expect.objectContaining({ body: '如何发布？' })
    : { title: 'Claude Code', body: '等你处理' })
})

it('元数据触发长日志重新核对，暂缓后恢复的同一卡只通知一次', async () => {
  const { host, a, card } = await reviewHost()
  await host.bridge.files()
  const q = card(a)
  await host.bridge.reportAttention([], healthy, [])
  await host.bridge.reportAttention([q], healthy, [])
  await host.bridge.reportAttention([], healthy, [], [q.sessionId])
  await host.bridge.reportAttention([], healthy, [], [q.sessionId])
  await host.bridge.reportAttention([q], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(1)
})

it('日志读不到时保留旧卡，点过「不用处理」的那张立即撤掉', () => {
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  try {
    const id = 'claude:/读不到'
    const card = (issueId: string) => ({ project: '', sessionId: id, source: 'claude', kind: 'approval', issueId, at: Date.now() }) as const
    tray.update([card('甲'), card('乙')], healthy, [id])
    tray.update([], healthy, [id], [], new Set([id]))
    expect(tray['cached'].map(item => item.issueId)).toEqual(['甲', '乙'])
    tray.update([], healthy, [id], [], new Set([id]), new Set(), undefined, undefined, [], validateDismissed([[id, '甲'], '坏数据']))
    expect(tray['cached'].map(item => item.issueId)).toEqual(['乙'])
  } finally { tray.dispose() }
})

it('会话离开清单满宽限期后清掉无时间卡、未完成首扫和文件观测', () => {
  vi.useFakeTimers()
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  try {
    const id = 'codex:/短暂'
    const other = 'codex:/基线'
    const issue = { project: '', sessionId: id, source: 'codex', kind: 'error', issueId: 'old', at: 0, timeRecorded: false } as const
    tray.observeLogs([{ product: 'codex', path: '/基线', identity: 'a', size: 20 }])
    tray.update([issue], healthy, [id, other], [], new Set([other]))
    tray.update([], healthy, [])
    vi.advanceTimersByTime(60_000)
    tray.update([issue], healthy, [id])
    expect(mock.notifications).toHaveLength(0)
    tray.update([], healthy, [])
    expect(tray['heldIssueKeys'].size).toBe(1)
    expect(tray['deferredSessions'].has(other)).toBe(true)
    expect(tray['firstObservation'].has(other)).toBe(true)
    vi.advanceTimersByTime(24 * 3_600_000 + 1)
    tray.update([], healthy, [])
    for (const map of ['heldIssueKeys', 'deferredSessions', 'firstObservation', 'absentSince'] as const) expect(tray[map].size).toBe(0)
  } finally { tray.dispose(); vi.useRealTimers() }
})

it('首扫核对跨两次清单，按原先的第 100 字节区分旧题和追加题', () => {
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  const id = 'claude:/p'
  const file = { path: '/p', product: 'claude' as const, identity: 'log', size: 100 }
  const issue = (offset: number) => ({ source: 'claude' as const, project: '', sessionId: id, kind: 'approval' as const,
    at: Date.now(), issueId: 'approval:log:question:byte:' + offset + ':0', nativeKind: 'question' as const, question: '题' + offset })
  try {
    tray.observeLogs([file])
    tray.update([], healthy, [id], [], new Set(), new Set([id]))
    tray.observeLogs([{ ...file, size: 200 }])
    tray.update([issue(50), issue(150)], healthy, [id])
    expect(mock.notifications).toEqual([expect.objectContaining({ body: '题150' })])
  } finally { tray.dispose() }
})

it('健康来源离场 25 小时后第一次更新就是回归时，无时间旧卡重新参与通知', () => {
  vi.useFakeTimers()
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  try {
    const issue = { source: 'claude', sessionId: 'claude:/p', project: '', kind: 'error', at: 0, timeRecorded: false } as const
    tray.update([issue], healthy, [issue.sessionId])
    tray.update([], healthy, [])
    vi.advanceTimersByTime(25 * 3_600_000)
    tray.update([issue], healthy, [issue.sessionId])
    expect(mock.notifications).toHaveLength(1)
  } finally { tray.dispose(); vi.useRealTimers() }
})

it.each(['目录', '文件'])('%s 检查报错打断离场计时，恢复后首扫仍只提醒追加题', scope => {
  vi.useFakeTimers()
  const tray = new MonitorTray('/icon', vi.fn(), vi.fn(), vi.fn())
  try {
    const id = 'claude:/p'
    tray.observeLogs([{ product: 'claude', path: '/p', identity: 'log', size: 100 }])
    tray.update([], healthy, [id], [], new Set([id]))
    tray.update([], healthy, [])
    vi.advanceTimersByTime(12 * 3_600_000)
    const failed = scope === '目录' ? { ...healthy, claude: 'error' as const } : healthy
    const failedIds = new Set(scope === '文件' ? [id] : [])
    tray.update([], failed, [], [], failedIds)
    vi.advanceTimersByTime(25 * 3_600_000)
    tray.update([], failed, [], [], failedIds)
    tray.update([], healthy, [])
    vi.advanceTimersByTime(12 * 3_600_000)
    const issue = (offset: number) => ({ project: '', source: 'claude' as const, kind: 'approval' as const, sessionId: id,
      at: Date.now(), issueId: 'approval:log:question:byte:' + offset + ':0', nativeKind: 'question' as const, question: '题' + offset })
    tray.update([issue(10), issue(120)], healthy, [id])
    expect(mock.notifications).toEqual([expect.objectContaining({ body: '题120' })])
  } finally { tray.dispose(); vi.useRealTimers() }
})

it('原生跳回仍在等待时点击中台，旧跳回失败不再定位', async () => {
  const pending = Promise.withResolvers<{ ok: false; reason: 'missing-window' }>()
  const focus = vi.fn(), hub = vi.fn()
  const tray = new MonitorTray('/icon', vi.fn(), focus, vi.fn(), hub, () => pending.promise)
  const q = { project: '', sessionId: 'claude:/a', issueId: 'approval:q', source: 'claude', kind: 'approval',
    nativeKind: 'question', question: '请选择', at: Date.now() } as const
  try {
    tray.update([], healthy, [q.sessionId])
    tray.update([q], healthy, [q.sessionId])
    tray.announce([{ id: 1, title: '中台' }])
    const jumping = mock.noticeClicks[0]!()
    mock.noticeClicks[1]!()
    pending.resolve({ ok: false, reason: 'missing-window' })
    await jumping
    expect(hub).toHaveBeenCalledExactlyOnceWith(1)
    expect(focus).not.toHaveBeenCalled()
  } finally { tray.dispose() }
})

it.each(['question', 'plan', 'permission', 'assistant', 'error'] as const)('末批旧 %s 卡静默，核对期间追加的新卡提醒一次', async kind => {
  const { host, a, card } = await reviewHost()
  const paths = Array.from({ length: 16 }, (_, i) => join(a, '..', i + '.jsonl'))
  for (const [i, path] of paths.entries()) {
    await writeFile(path, '{}\n')
    await utimes(path, 100 + i, 100 + i)
  }
  const first = await host.bridge.files()
  expect(first).toHaveLength(19)
  const path = paths[0]!
  const id = card(path).sessionId
  await host.bridge.reportAttention([], healthy, [id])
  await host.bridge.reportAttention([], healthy, [], [id])
  await appendFile(path, '{}\n')
  const second = await host.bridge.files()
  const file = second.find(log => log.path === path)!
  expect(file.size).toBe(6)
  const { nativeKind, question, ...base } = card(path)
  const record = (offset: number) => (kind === 'error' ? 'failure:' : kind === 'assistant' ? '' : 'approval:') + file.identity + ':' + kind + ':byte:' + offset + ':0'
  const old = { ...base, kind: kind === 'error' ? 'error' as const : 'approval' as const, issueId: record(0),
    ...(kind !== 'error' && kind !== 'assistant' && { nativeKind: kind, question: '旧题' }) }
  const live = { ...old, issueId: record(3), ...(old.nativeKind && { question: '新题' }) }
  await host.bridge.reportAttention([old, live], healthy, [])
  await host.bridge.reportAttention([old, live], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(1)
  expect(host.notify.mock.calls[0]![0].body).toBe(old.nativeKind ? '新题' : kind === 'error' ? '出错了' : '等你处理')
})

it('同位置原生题按完整题干、记录时间及选项辨认，改写同一行时未变的卡保持静默', async () => {
  const { host, a } = await reviewHost()
  const at = Date.now() - 10_000
  const long = '选'.repeat(65)
  const record = (timestamp: number, ending: string, option: string) => JSON.stringify({
    type: 'assistant', timestamp, message: { content: [
      { type: 'tool_use', id: 'choice', name: 'AskUserQuestion', input: { questions: [
        { question: long + ending, options: [{ label: '一', description: option }], multiSelect: true },
      ] } },
    ] },
  }) + '\n'
  const old = record(at, '甲', '红')
  await writeFile(a, old)
  let wake = () => {}
  const { first, reports, poll } = observeAttention(host.bridge.reportAttention)
  vi.stubGlobal('dshDesktop', { generationMonitor: { ...host.bridge, reportAttention: reports,
    usage: async () => null, processes: async () => null, subscribe(fn: () => void) { wake = fn; return () => {} } } })
  const stop = startMonitor(() => {})
  onTestFinished(() => { stop(); vi.unstubAllGlobals() })
  expect(await first).toBe(true)
  expect(host.notify).not.toHaveBeenCalled()
  const id = reports.mock.lastCall![0][0]!.issueId
  let padding = ''
  for (const [row, count] of [
    [record(at, '乙', '红'), 1], [record(at, '乙', '蓝'), 2], [record(at + 1, '乙', '蓝'), 3],
    [record(at + 1, '乙', '蓝'), 3],
  ] as const) {
    padding += '{}\n'
    await writeFile(a, row + padding)
    const calls = reports.mock.results.length
    await poll(wake)
    expect(reports.mock.results.length).toBeGreaterThan(calls)
    expect(reports.mock.lastCall![0][0]!.issueId).toBe(id)
    expect(host.notify).toHaveBeenCalledTimes(count)
  }
})

// 冻结后台定时器，使测试能明确选择先改写或先核对原始卡片。
function controlCardTimer() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  onTestFinished(() => { vi.useRealTimers() })
}

async function finishBackgroundCards(path: string) {
  const done = Promise.withResolvers<void>()
  const open = fs.open
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    const handle = await open(...args)
    if (args[0] === path) {
      const close = handle.close.bind(handle)
      handle.close = async () => { await close(); done.resolve() }
    }
    return handle
  })
  try { await vi.advanceTimersByTimeAsync(250); await done.promise }
  finally { spy.mockRestore() }
}

it.each(['已核实', '待核实'])('同一行两道原生题只改一题，按%s的原始卡片内容判定', async mode => {
  controlCardTimer()
  const { host, a, card } = await reviewHost()
  const at = Date.now()
  const block = (id: string, question: string) => ({ type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question }] } })
  const row = (question: string) => JSON.stringify({ type: 'assistant', timestamp: at,
    message: { content: [block('one', '保留题'), block('two', question)] } }) + '\n'
  await writeFile(a, row('原题'))
  const file = (await host.bridge.files()).find(log => log.path === a)!
  const id = card(a).sessionId
  await host.bridge.reportAttention([], healthy, [], [id])
  if (mode === '已核实') await finishBackgroundCards(a)
  await writeFile(a, row('新题') + '{}\n')
  await host.bridge.files()
  const issue = (index: number, question: string) => ({ ...card(a), at, question,
    issueId: 'approval:' + file.identity + ':question:byte:0:' + index,
    recordContent: JSON.stringify([{ question, header: '', multiSelect: false, options: [] }]) })
  await host.bridge.reportAttention([issue(0, '保留题'), issue(1, '新题')], healthy, [])
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(mode === '已核实' ? ['新题'] : ['保留题', '新题'])
})

it('清单和首次读取之间同一 inode 改写并增长时，窗口只收到摘要核实的内容', async () => {
  const { host, a } = await reviewHost()
  await writeFile(a, '旧题\n')
  const log = (await host.bridge.files()).find(file => file.path === a)!
  await appendFile(a, '{}\n')
  expect(await host.bridge.read(a, 0, 512)).toMatchObject({ data: Buffer.from('旧题\n'), size: log.size })
  await writeFile(a, '新题\n{}\n{}\n')
  expect(await host.bridge.read(a, 0, 512)).toBeNull()
  expect((await host.bridge.files()).find(file => file.path === a)).toMatchObject({ identity: log.identity, cursorRevision: 1 })
  expect(utf8(await host.bridge.read(a, 0, 512))).toBe('新题\n{}\n{}\n')
})

it('首轮同一条未写完的提问后来补齐，虽然起点在旧末尾之前也只提醒一次', async () => {
  const { host, a, card } = await reviewHost()
  await writeFile(a, '{"type":"assistant","message":{"content":[')
  const log = (await host.bridge.files()).find(file => file.path === a)!
  await host.bridge.reportAttention([], healthy, [], [card(a).sessionId])
  await appendFile(a, '{"type":"tool_use","id":"q","name":"AskUserQuestion"}]}}\n')
  await host.bridge.files()
  const live = { ...card(a), issueId: 'approval:' + log.identity + ':question:byte:0:0', recordContent: '[]' }
  await host.bridge.reportAttention([live], healthy, [])
  await host.bridge.reportAttention([live], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(1)
})

it('同 inode 离开清单后带着同位置的新题回来，重新建基线不会吞掉新提醒', async () => {
  const { host, a, card } = await reviewHost()
  const file = (await host.bridge.files()).find(log => log.path === a)!
  const original = { ...card(a), issueId: 'approval:' + file.identity + ':question:byte:0:0', recordContent: '原选项' }
  await host.bridge.reportAttention([original], healthy, [])
  await rename(a, a + '.away')
  await host.bridge.files()
  await host.bridge.reportAttention([], healthy, [])
  await writeFile(a + '.away', '新选项\n')
  await rename(a + '.away', a)
  expect((await host.bridge.files()).find(log => log.path === a)?.identity).toBe(file.identity)
  await host.bridge.reportAttention([{ ...original, recordContent: '新选项' }], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(1)
})

it('首扫不可读，恢复后仍待首次核对，第三轮只通知原位置改写的新题', async () => {
  controlCardTimer()
  const { host, a, card } = await reviewHost()
  const at = Date.now()
  const row = (question: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content:
    ['保留', question].map((text, index) => ({ type: 'tool_use', name: 'AskUserQuestion', id: String(index), input: { questions: [{ question: text }] } })) } }) + '\n'
  await writeFile(a, row('原题'))
  await chmod(a, 0)
  try {
    const id = card(a).sessionId
    expect((await host.bridge.files()).some(file => file.path === a)).toBe(false)
    expect((await host.bridge.health())?.failedSessionIds).toContain(id)
    await host.bridge.reportAttention([], healthy, [id])
    await chmod(a, 0o600)
    const recovered = (await host.bridge.files()).find(file => file.path === a)!
    expect(recovered.size).toBe(Buffer.byteLength(row('原题')))
    await host.bridge.reportAttention([], healthy, [], [id])
    expect(host.notify).not.toHaveBeenCalled()
    await finishBackgroundCards(a)
    await writeFile(a, row('新题') + '{}\n')
    const changed = (await host.bridge.files()).find(file => file.path === a)!
    expect(changed).toMatchObject({ identity: recovered.identity, cursorRevision: 1 })
    const issues = ['保留', '新题'].map((question, index) => ({ ...card(a), at, question,
      issueId: 'approval:' + changed.identity + ':question:byte:0:' + index,
      recordContent: JSON.stringify([{ question, header: '', multiSelect: false, options: [] }]) }))
    await host.bridge.reportAttention(issues, healthy, [])
    await host.bridge.reportAttention(issues, healthy, [])
    expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '新题' }))
  } finally { await chmod(a, 0o600) }
})

it.each([false, true])('后台刷新换代后窗口旧游标返回空，重新取清单后可读，改写后增长 %s', async grow => {
  const { host, a } = await reviewHost()
  const old = '原题\n'
  const next = '新题\n{}\n' + (grow ? '{}\n' : '')
  await writeFile(a, old)
  const initial = (await host.bridge.files()).find(log => log.path === a)!
  await appendFile(a, '{}\n')
  await host.bridge.chat!.state()
  expect(await host.bridge.read(a, 0, 64)).toMatchObject({ data: Buffer.from(old), size: initial.size })
  await writeFile(a, next)
  await host.bridge.chat!.state()
  expect(await host.bridge.read(a, 2, 64)).toBeNull()
  const latest = (await host.bridge.files()).find(log => log.path === a)!
  if (grow) expect(latest).toMatchObject({ identity: initial.identity, cursorRevision: 1 })
  else expect(latest.identity).not.toBe(initial.identity)
  expect(utf8(await host.bridge.read(a, 0, 64))).toBe(next)
})

it('窗口已销毁时日志事件跳过 Electron 可见性查询', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'monitor-destroyed-')))
  await mkdir(join(home, '.claude/projects/demo'), { recursive: true })
  let change!: (event: string, name: string) => void
  const watch = (_: string, _options: object, listener: typeof change) => {
    change = listener
    return Object.assign(new EventEmitter(), { close() {} })
  }
  const host = await standaloneFixture(home, watch)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    await host.bridge.files()
    vi.advanceTimersByTime(250)
    vi.spyOn(host.window, 'isDestroyed').mockReturnValue(true)
    const visible = vi.spyOn(host.window, 'isVisible').mockImplementation(() => { throw new Error('窗口已销毁') })
    expect(() => change('change', 'demo/a.jsonl')).not.toThrow()
    vi.advanceTimersByTime(1500)
    expect(visible).not.toHaveBeenCalled()
  } finally { host.dispose(); vi.useRealTimers(); await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
})

it('分片读完后后台换代，旧上报不会占用新题卡号，其他会话同轮正常提醒', async () => {
  const { host, a, b, card } = await reviewHost()
  const first = await host.bridge.files()
  await host.bridge.reportAttention([], healthy, [])
  const location = (path: string) => 'approval:' + first.find(log => log.path === path)!.identity + ':question:byte:0:0'
  const old = { ...card(a), issueId: location(a), question: '旧内容', recordContent: '旧内容' }
  const other = { ...card(b), issueId: location(b), question: '另一会话', recordContent: '另一会话' }
  expect(utf8(await host.bridge.read(a, 0, 3))).toBe('{}\n')
  await writeFile(a, '新内容\n')
  await host.bridge.chat!.state()
  expect(await host.bridge.reportAttention([old, other], healthy, [])).toBe(false)
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '另一会话' }))
  await host.bridge.files()
  const current = { ...old, question: '新内容', recordContent: '新内容' }
  await host.bridge.reportAttention([current, other], healthy, [])
  await host.bridge.reportAttention([current, other], healthy, [])
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['另一会话', '新内容'])
})

async function pollReviewHost(bridge: Awaited<ReturnType<typeof reviewHost>>['host']['bridge'], read = bridge.read) {
  const { reports, first, poll } = observeAttention(bridge.reportAttention)
  let wake = () => {}
  vi.stubGlobal('document', { documentElement: { dataset: { foreground: 'false' } } })
  vi.stubGlobal('dshDesktop', { generationMonitor: { ...bridge, read, chat: undefined, processes: async () => null,
    usage: async () => null, reportAttention: reports, subscribe(fn: () => void) { wake = fn; return () => {} } } })
  const stop = startMonitor(() => {})
  onTestFinished(() => { stop(); vi.unstubAllGlobals() })
  await first
  return { reports, poll: async () => {
    const count = reports.mock.results.length
    const result = await poll(wake)
    expect(reports.mock.results.length).toBeGreaterThan(count)
    return result
  } }
}

it.each(['分片后的后台扫描', '窗口分片', '目录监听', '上报前写盘'])('清单之后的回答已被%s看到，只延后这份日志，核实后只通知仍待答的题', async observedBy => {
  let changed: ((event: string, name: string) => void) | undefined
  const { host, a, b } = await reviewHost(observedBy === '目录监听' ? (root, _options, listener) => {
    if (root.endsWith('/.claude/projects')) changed = listener
    return Object.assign(new EventEmitter(), { close() {} })
  } : undefined)
  const ask = (id: string) => JSON.stringify({ type: 'assistant', timestamp: Date.now(), message: { content: [
    { type: 'tool_use', id, name: 'AskUserQuestion', input: { questions: [{ question: id }] } },
  ] } }) + '\n'
  let answer = false
  const { poll } = await pollReviewHost(host.bridge, async (path, offset, max) => {
    if (answer && path === a) {
      answer = false
      const slice = observedBy !== '窗口分片' ? await host.bridge.read(path, offset, max) : undefined
      await appendFile(a, JSON.stringify({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: '已答', content: '甲' },
      ] } }) + '\n')
      if (slice) {
        if (observedBy === '分片后的后台扫描') await host.bridge.chat!.state()
        if (observedBy === '目录监听') changed!('change', 'demo/a.jsonl')
        return slice
      }
    }
    return host.bridge.read(path, offset, max)
  })
  await appendFile(a, ask('仍待答') + ask('已答'))
  await appendFile(b, ask('另一会话'))
  answer = true
  await poll()
  expect(answer).toBe(false)
  expect(host.notify.mock.calls.map(([n]) => n.body)).toEqual(['另一会话'])
  await poll()
  await poll()
  expect(host.notify.mock.calls.map(([n]) => n.body)).toEqual(['另一会话', '仍待答'])
})

it.each([false, true])('额外目录首次打开失败，恢复后核对入口，按首次可读的内容和末尾通知，同时改写=%s', async rewrite => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { host, c } = await reviewHost()
  const timestamp = Date.now()
  const ask = (call_id: string, question: string) => JSON.stringify({ type: 'response_item', timestamp,
    payload: { type: 'function_call', name: 'request_user_input', call_id, arguments: JSON.stringify({ questions: [{ question }] }) } }) + '\n'
  const old = ask('a', '旧题')
  await writeFile(c, old + ask('b', '原题'))
  await chmod(c, 0)
  const { reports, poll } = await pollReviewHost(host.bridge)
  expect(reports.mock.lastCall?.[2]).toContain('codex:' + c)
  await chmod(c, 0o600)
  vi.setSystemTime(timestamp + 1600)
  await poll()
  expect(reports.mock.lastCall?.[3]).toContain('codex:' + c)
  if (rewrite) await writeFile(c, old + ask('b', '改题') + ask('c', '新题'))
  else await appendFile(c, ask('c', '新题'))
  await poll()
  expect(host.notify).not.toHaveBeenCalled()
  await appendFile(c, JSON.stringify({ type: 'session_meta', payload: { id: 'thread', source: 'cli' } }) + '\n')
  await poll()
  await poll()
  expect(reports.mock.lastCall?.[0].map(q => q.question).sort()).toEqual(['旧题', rewrite ? '改题' : '原题', '新题'].sort())
  expect(host.notify.mock.calls.map(([n]) => n.body).sort()).toEqual(rewrite ? ['改题', '新题'].sort() : ['新题'])
})

it('Antigravity 同一步更新选项，旧通知跳回最新卡，换代换题后不跳回', async () => {
  const jump = vi.fn(async () => ({ ok: false, reason: 'missing-window' } as const))
  const open = vi.fn(), focus = vi.fn()
  const tray = new MonitorTray('/icon', open, focus, vi.fn(), undefined, jump)
  try {
    const first = { project: '', source: 'antigravity', sessionId: 'antigravity:/p', kind: 'approval', at: Date.now(),
      issueId: 'approval:1:2:0:question:byte:0:0', nativeKind: 'question', question: '选一个', recordRevision: 1, contentDigest: 'a'.repeat(64) } as const
    const latest = { ...first, contentDigest: 'b'.repeat(64) }
    const ids = [first.sessionId]
    tray.update([], healthy, ids)
    tray.update([first], healthy, ids)
    tray.update([latest], healthy, ids)
    expect(mock.notifications).toHaveLength(1)
    await mock.noticeClicks[0]!()
    expect(jump).toHaveBeenCalledExactlyOnceWith(latest.sessionId, latest.issueId)
    expect(focus).toHaveBeenCalledExactlyOnceWith({ ...latest, openFailed: true })
    tray.update([{ ...latest, recordRevision: 2, question: '另一题', contentDigest: 'c'.repeat(64) }], healthy, ids)
    await mock.noticeClicks[0]!()
    expect(open).toHaveBeenCalledOnce()
    expect(jump).toHaveBeenCalledTimes(1)
  } finally { tray.dispose() }
})

it('额外目录恢复后后台先读到旧日志，窗口随后读到换代新题时沿用首次可读的身份', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { host, c } = await reviewHost()
  const ask = (question: string) => JSON.stringify({ type: 'response_item', timestamp: Date.now(), payload: {
    type: 'function_call', name: 'request_user_input', call_id: 'q', arguments: JSON.stringify({ questions: [{ question }] }),
  } }) + '\n'
  await writeFile(c, ask('旧题'))
  await chmod(c, 0)
  const { poll, reports } = await pollReviewHost(host.bridge)
  expect(reports.mock.lastCall?.[2]).toContain('codex:' + c)
  await chmod(c, 0o600)
  vi.setSystemTime(Date.now() + 1600)
  await host.bridge.chat!.state()
  expect((await host.bridge.health())?.failedSessionIds).toContain('codex:' + c)
  await writeFile(c + '.new', ask('新题'))
  await rename(c + '.new', c)
  await poll()
  expect(reports.mock.lastCall?.[3]).toContain('codex:' + c)
  await appendFile(c, JSON.stringify({ type: 'session_meta', payload: { id: 'thread', source: 'cli' } }) + '\n')
  await poll()
  await poll()
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '新题' }))
})

it('首扫清单后、健康请求前后台读通额外目录，保留失败 ID 和首次可读末尾', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => { vi.useRealTimers() })
  const { host, c, card } = await reviewHost()
  await chmod(c, 0)
  expect((await host.bridge.files()).some(file => file.path === c)).toBe(false)
  await chmod(c, 0o600)
  vi.setSystemTime(Date.now() + 2000)
  await host.bridge.chat!.state()
  const id = 'codex:' + c
  const health = await host.bridge.health()
  expect(health?.failedSessionIds).toContain(id)
  await host.bridge.reportAttention([], healthy, health!.failedSessionIds!)
  await appendFile(c, '{}\n')
  const log = (await host.bridge.files()).find(file => file.path === c)!
  const questions = [0, 3].map(offset => ({ ...card(c), question: String(offset), issueId: 'approval:' + log.identity + ':question:byte:' + offset + ':0' }))
  await host.bridge.reportAttention(questions, healthy, [])
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['3'])
})

it('同轮 Codex 第二片含回执，第一片的问题不通知', async () => {
  const { host, c } = await reviewHost()
  await writeFile(c, JSON.stringify({ type: 'session_meta', payload: { source: 'cli', id: 'thread' } }) + '\n')
  const { poll } = await pollReviewHost(host.bridge)
  const ask = (call_id: string) => JSON.stringify({ type: 'response_item', timestamp: Date.now(), payload: { type: 'function_call',
    name: 'request_user_input', call_id, arguments: JSON.stringify({ questions: [{ question: call_id }] }) } }) + '\n'
  await appendFile(c, ask('已答') + ask('待答') + '{}'.padEnd(1_500_000) + '\n' + JSON.stringify({ type: 'response_item',
    payload: { type: 'function_call_output', call_id: '已答', output: '{"answers":{"q":{"answers":["甲"]}}}' } }) + '\n')
  await poll()
  expect(host.notify).not.toHaveBeenCalled()
  await poll()
  await poll()
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['待答'])
})

it('半条 Codex 回执保留托盘，补齐后只通知仍待答的问题', async () => {
  const { host, c } = await reviewHost()
  await writeFile(c, JSON.stringify({ type: 'session_meta', payload: { source: 'cli', id: 'thread' } }) + '\n')
  const read = vi.fn(host.bridge.read)
  const { poll } = await pollReviewHost(host.bridge, read)
  const ask = (call_id: string) => JSON.stringify({ type: 'response_item', timestamp: Date.now(), payload: { type: 'function_call',
    name: 'request_user_input', call_id, arguments: JSON.stringify({ questions: [{ question: call_id }] }) } }) + '\n'
  const answer = JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: '已答',
    output: '{"answers":{"q":{"answers":["甲"]}}}' } }) + '\n'
  await appendFile(c, ask('已答') + ask('待答') + answer.slice(0, -4))
  await poll()
  read.mockClear()
  await poll()
  expect(read).not.toHaveBeenCalled()
  expect(host.title).toHaveBeenLastCalledWith('')
  expect(host.notify).not.toHaveBeenCalled()
  await appendFile(c, answer.slice(-4))
  await poll()
  await poll()
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['待答'])
})

it.each(['最后一批核对', '发送第一张卡'])('十三份日志同时上报，%s时写入回执，保留旧卡并只补发仍有效的卡', async when => {
  const { host, a, card } = await reviewHost()
  const paths = Array.from({ length: 13 }, (_, index) => join(a, '..', index + '.jsonl'))
  await Promise.all(paths.map(path => writeFile(path, '{}\n')))
  await host.bridge.files()
  const previous = { ...card(paths[1]!, '原题'), question: '原题' }
  await host.bridge.reportAttention([previous], healthy, [])
  const issues = paths.map((path, index) => ({ ...card(path, '新题'), question: String(index) }))
  const answer = () => appendFileSync(paths[1]!, JSON.stringify({ type: 'user', message: { content: [
    { type: 'tool_result', tool_use_id: '新题', content: '已选' },
  ] } }) + '\n')
  if (when === '发送第一张卡') host.notify.mockImplementationOnce(answer)
  else {
    const realpath = fs.realpath.bind(fs)
    const check = vi.spyOn(fs, 'realpath').mockImplementation(async path => {
      if (path === paths[12]) { check.mockRestore(); answer() }
      return realpath(path)
    })
    onTestFinished(() => check.mockRestore())
  }
  expect(await host.bridge.reportAttention(issues, healthy, [])).toBe(false)
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(issues.filter((_, i) => i !== 1).map(i => i.question))
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 13')
  await host.bridge.files()
  const current = issues.filter((_, i) => i !== 1)
  await host.bridge.reportAttention([...current, previous], healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(12)
  await host.bridge.reportAttention(issues, healthy, [])
  await host.bridge.reportAttention(issues, healthy, [])
  expect(host.notify).toHaveBeenCalledTimes(13)
})

it('同一日志发出第一张原生卡后写入回执，重算时只补发余下有效的新卡', async () => {
  const { host, a, card } = await reviewHost()
  await host.bridge.files()
  await host.bridge.reportAttention([], healthy, [])
  const issues = ['仍待答', '已答', '另一题'].map(id => ({ ...card(a, id), question: id }))
  host.notify.mockImplementationOnce(() => appendFileSync(a, JSON.stringify({
    type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: '已答' }] },
  }) + '\n'))
  expect(await host.bridge.reportAttention(issues, healthy, [])).toBe(false)
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['仍待答'])
  expect(host.title).toHaveBeenLastCalledWith('')
  const next = [issues[0]!, issues[2]!]
  await host.bridge.files()
  await host.bridge.reportAttention(next, healthy, [])
  await host.bridge.reportAttention(next, healthy, [])
  expect(host.notify.mock.calls.map(([notice]) => notice.body)).toEqual(['仍待答', '另一题'])
  expect(host.title).toHaveBeenLastCalledWith('等你处理 · 2')
})

it('第一张通知被点击时第二张仍在核对，提交后跳回点击的卡', async () => {
  const open = vi.fn()
  const jump = vi.fn(async () => ({ ok: true as const }))
  const tray = new MonitorTray('/icon', open, vi.fn(), vi.fn(), undefined, jump)
  onTestFinished(() => tray.dispose())
  const issues = ['一', '二'].map(id => ({ sessionId: 'claude:/' + id, source: 'claude' as const,
    kind: 'approval' as const, nativeKind: 'question' as const, project: '', issueId: 'approval:' + id, at: Date.now() }))
  const ids = issues.map(issue => issue.sessionId)
  await tray.update([], healthy, ids)
  const last = Promise.withResolvers<boolean>()
  const checking = Promise.withResolvers<void>()
  const update = tray.update(issues, healthy, ids, [], new Set(), new Set(), undefined, {
    current: () => true, deferChanges() {},
    async check(id) { if (id === ids[0]) return true; checking.resolve(); return last.promise },
  })
  await checking.promise
  const clicked = mock.noticeClicks[0]!()
  last.resolve(true)
  await update
  await clicked
  expect(jump).toHaveBeenCalledExactlyOnceWith(ids[0], issues[0]!.issueId)
  expect(open).not.toHaveBeenCalled()
})

it.each(['改写中段题干', '保留中段题干'])('大日志%s后追加回执，提醒前全文核验只通知核实的题目一次', async scenario => {
  const rewrite = scenario === '改写中段题干'
  const { host, a, card } = await reviewHost()
  const pad = ' '.repeat(2200 * 1024) + '\n'
  const question = (text: string) => JSON.stringify({ type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question: text }] } },
  ] } }) + '\n'
  const body = (text: string) => pad + question(text) + pad
  await writeFile(a, body('旧题'))
  const first = (await host.bridge.files()).find(log => log.path === a)!
  await host.bridge.reportAttention([], healthy, [])
  const old = { ...card(a), issueId: 'approval:' + first.identity + ':question:byte:' + pad.length + ':0', question: '旧题' }
  if (rewrite) await writeFile(a, body('新题'))
  await appendFile(a, '{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"q"}]}}\n')
  const listing = (await host.bridge.files()).find(log => log.path === a)!
  expect(listing.cursorRevision).toBeUndefined()
  expect(await host.bridge.reportAttention([old], healthy, [])).toBe(!rewrite)
  if (rewrite) {
    expect(host.notify).not.toHaveBeenCalled()
    expect((await host.bridge.files()).find(log => log.path === a)?.cursorRevision).toBe(1)
  }
  const checked = { ...old, question: rewrite ? '新题' : '旧题' }
  await host.bridge.reportAttention([checked], healthy, [])
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: checked.question }))
})

it('大日志首轮托盘基线暂缓时，中段原位置改成新题再追加只提醒新题', async () => {
  const { host, a, card } = await reviewHost()
  const at = Date.now()
  const pad = ' '.repeat(2200 * 1024) + '\n'
  const line = (question: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question }] } },
  ] } }) + '\n'
  await writeFile(a, pad + line('旧题') + pad)
  const file = (await host.bridge.files()).find(log => log.path === a)!
  await host.bridge.reportAttention([], healthy, [], [card(a).sessionId])
  await writeFile(a, pad + line('新题') + pad + '{}\n')
  await host.bridge.files()
  const issue = { ...card(a), at, question: '新题', issueId: 'approval:' + file.identity + ':question:byte:' + pad.length + ':0',
    recordContent: JSON.stringify([{ question: '新题', header: '', multiSelect: false, options: [] }]) }
  await host.bridge.reportAttention([issue], healthy, [])
  await host.bridge.reportAttention([issue], healthy, [])
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '新题' }))
})

it.each(['追加整行', '补齐半行'])('首份清单包含冷日志，已有题静默，首扫后%s的新题只提醒一次', async mode => {
  const { host, a } = await reviewHost()
  const dir = join(a, '..')
  const cold = join(dir, '冷日志.jsonl')
  const other = join(dir, '旧题.jsonl')
  const question = (text: string) => JSON.stringify({ type: 'assistant', timestamp: Date.now(),
    message: { content: [{ type: 'tool_use', name: 'AskUserQuestion', id: text, input: { questions: [{ question: text }] } }] } }) + '\n'
  const appended = question('追加题')
  const split = mode === '补齐半行' ? appended.indexOf('tool_use') : 0
  for (const path of [cold, other]) {
    await writeFile(path, question('已有题') + (path === cold ? appended.slice(0, split) : ''))
    await utimes(path, 100, 100)
  }
  await Promise.all(Array.from({ length: 55 }, (_, i) => writeFile(join(dir, i + '.jsonl'), '{}\n')))
  const { first, reports } = observeAttention(host.bridge.reportAttention)
  const listed = await host.bridge.files()
  expect(listed.map(file => file.path)).toEqual(expect.arrayContaining([cold, other]))
  expect((await host.bridge.health())?.failedSessionIds ?? []).toEqual([])
  let snapshot: MonitorSnapshot | undefined
  vi.stubGlobal('dshDesktop', { generationMonitor: { ...host.bridge, usage: async () => null, processes: async () => null, reportAttention: reports } })
  const stop = startMonitor(value => { snapshot = value })
  try {
    expect(await first).toBe(true)
    expect(snapshot?.health?.claude.status).toBe('ok')
    expect(host.notify).not.toHaveBeenCalled()
    await appendFile(cold, appended.slice(split))
    host.window.webContents.send('monitor:changed', undefined)
    await vi.waitFor(() => {
      const reported = reports.mock.lastCall?.[0] ?? []
      expect(reported.filter(issue => issue.question === '已有题')).toHaveLength(2)
      expect(reported.some(issue => issue.question === '追加题')).toBe(true)
    }, { timeout: 5000 })
    await reports.mock.results.at(-1)!.value
    await host.bridge.reportAttention(...reports.mock.lastCall!)
    expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '追加题' }))
  } finally { stop(); vi.unstubAllGlobals() }
})

// 只拦目标日志的首次读取。其他文件的后台读取不能消耗这次模拟故障。
function pauseCardRead(path: string, fail: boolean) {
  const entered = Promise.withResolvers<Parameters<typeof fs.open>[0]>(), resume = Promise.withResolvers<void>()
  const open = fs.open
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
    if (args[0] !== path) return open(...args)
    spy.mockRestore()
    const handle = await open(...args)
    const read = handle.read.bind(handle)
    handle.read = async (...range: Parameters<typeof read>) => {
      entered.resolve(args[0])
      await resume.promise
      if (fail) throw new Error('模拟首段读取失败')
      return read(...range)
    }
    return handle
  })
  onTestFinished(() => { resume.resolve(); spy.mockRestore() })
  return { entered: entered.promise, resume: resume.resolve }
}

it.each(['等长改写', '改写后追加并遇到读错', '补齐半行并遇到读错'] as const)('卡片尚未解析时%s，托盘等核验成功才提醒新题一次', async mode => {
  controlCardTimer()
  const { host, a, card } = await reviewHost()
  const at = Date.now()
  const row = (question: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question }] } },
  ] } }) + '\n'
  const incomplete = mode === '补齐半行并遇到读错'
  await writeFile(a, incomplete ? row('新题').slice(0, -5) : row('旧题'))
  const first = (await host.bridge.files()).find(file => file.path === a)!
  const id = card(a).sessionId
  await host.bridge.reportAttention([], healthy, [], [id])
  const retry = mode !== '等长改写'
  if (incomplete) await appendFile(a, row('新题').slice(-5))
  else await writeFile(a, row('新题') + (retry ? '{}\n' : ''))
  const listed = (await host.bridge.files()).find(file => file.path === a)!
  expect(listed.size).toBe(first.size + (incomplete ? 5 : retry ? 3 : 0))
  const issue = { ...card(a), at, question: '新题', issueId: 'approval:' + listed.identity + ':question:byte:0:0',
    recordContent: JSON.stringify([{ question: '新题', header: '', multiSelect: false, options: [] }]) }
  const read = pauseCardRead(a, retry)
  const report = host.bridge.reportAttention([issue], healthy, [])
  expect(await read.entered).toBe(a)
  // 首批后台解析与托盘共用这次读取，等它启动后再让读取失败。
  if (retry) await vi.advanceTimersByTimeAsync(250)
  expect(host.notify).not.toHaveBeenCalled()
  read.resume()
  if (retry) {
    expect(await report).toBe(false)
    expect(host.notify).not.toHaveBeenCalled()
    const wake = Promise.withResolvers<void>()
    const stop = host.bridge.subscribe(() => wake.resolve())
    const open = vi.spyOn(fs, 'open')
    try {
      await vi.advanceTimersByTimeAsync(59_999)
      expect(await host.bridge.reportAttention([issue], healthy, [])).toBe(false)
      expect(open.mock.calls.some(([path]) => path === a)).toBe(false)
      await vi.advanceTimersByTimeAsync(1)
      await wake.promise
    } finally { open.mockRestore(); stop() }
    await host.bridge.files()
    expect(await host.bridge.reportAttention([issue], healthy, [])).toBe(true)
  } else expect(await report).toBe(true)
  await host.bridge.reportAttention([issue], healthy, [])
  expect(host.notify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: '新题' }))
})

it('首扫之后旧卡补算读错时，同会话没有字节位置的新错误恢复后照常提醒', async () => {
  controlCardTimer()
  const { host, a, card } = await reviewHost()
  const at = Date.now()
  const row = (question: string) => JSON.stringify({ type: 'assistant', timestamp: at, message: { content: [
    { type: 'tool_use', id: 'q', name: 'AskUserQuestion', input: { questions: [{ question }] } },
  ] } }) + '\n'
  await writeFile(a, row('旧题'))
  await host.bridge.files()
  const id = card(a).sessionId
  await host.bridge.reportAttention([], healthy, [], [id])
  await writeFile(a, row('新题') + '{}\n')
  const listed = (await host.bridge.files()).find(file => file.path === a)!
  const issue = { ...card(a), at, question: '新题', issueId: 'approval:' + listed.identity + ':question:byte:0:0',
    recordContent: JSON.stringify([{ question: '新题', header: '', multiSelect: false, options: [] }]) }
  // 续跑失败这类提醒的编号不带字节位置，不经过开机基线比对。
  const { nativeKind: _, ...plain } = card(a, 'task-1')
  const failure = { ...plain, kind: 'error', question: '续跑失败' } as const
  const read = pauseCardRead(a, true)
  const report = host.bridge.reportAttention([issue], healthy, [])
  expect(await read.entered).toBe(a)
  await vi.advanceTimersByTimeAsync(250)
  read.resume()
  expect(await report).toBe(false)
  expect(host.notify).not.toHaveBeenCalled()
  const wake = Promise.withResolvers<void>()
  const stop = host.bridge.subscribe(() => wake.resolve())
  try {
    await vi.advanceTimersByTimeAsync(60_000)
    await wake.promise
  } finally { stop() }
  await host.bridge.files()
  expect(await host.bridge.reportAttention([issue, failure], healthy, [])).toBe(true)
  expect(host.notify.mock.calls.map(([notice]) => notice.body).sort()).toEqual(['出错了', '新题'].sort())
})

it('额度提醒与等你确认开关互不影响，老用户迁移后保持独立且旧设置文件仍兼容旧版', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-quota-migration-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  // 老用户之前关闭了 approval，尚未生成 monitor-options.json。
  await writeFile(join(home, 'monitor-settings.json'), JSON.stringify(['approval']))
  const host = await standaloneFixture(home)
  try {
    const settings = host.bridge.settings!
    const initial = await settings.get()
    expect(initial.disabled).toEqual(['approval'])
    expect(initial.options).toEqual({ quota: false, done: false, openAtLogin: 'off' })
    expect(JSON.parse(await readFile(join(home, 'monitor-options.json'), 'utf8'))).toEqual({ quota: false, done: false })

    // 重新打开 approval 不应连带打开 quota。
    const afterApproval = await settings.set('approval', true)
    expect(afterApproval.disabled).toEqual([])
    expect(afterApproval.options.quota).toBe(false)
    const low = { observedAt: Date.now(), agent: 'codex', kind: 'low', exhausted: false, window: '5h', left: 5 } as const
    await host.bridge.reportUsageAlerts([low])
    expect(host.notify).not.toHaveBeenCalled()

    // 打开 quota 后重新投递额度会立即发出提醒；此时再关闭 approval 也不影响额度预警。
    await settings.setOption('quota', true)
    await settings.set('approval', false)
    await host.bridge.reportUsageAlerts([low])
    expect(host.notify).toHaveBeenCalledTimes(1)
    expect(host.notify.mock.lastCall?.[0].title).toBe('Codex 额度只剩 5%')

    // 关 quota 不影响普通确认通知和中台 announce，关 approval 才影响。
    await settings.setOption('quota', false)
    await settings.set('approval', true)
    const file = join(home, '.claude/projects/demo/one.jsonl')
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, '{}\n')
    await host.bridge.files()
    await host.bridge.reportAttention([], healthy, [])
    const asked = { project: '监控台', sessionId: 'claude:' + file, source: 'claude', kind: 'approval', summary: '需要发布吗？', at: Date.now() } as const
    // 刚写入的日志可能还在核对，上报会被退回，界面下一轮会重报。
    await vi.waitFor(async () => {
      await host.bridge.files()
      expect(await host.bridge.reportAttention([asked], healthy, [])).toBe(true)
    }, { timeout: 5000, interval: 100 })
    expect(host.notify).toHaveBeenCalledTimes(2)
    expect(host.notify.mock.lastCall?.[0]).toEqual({ title: 'Claude Code · 监控台', body: '等你处理：需要发布吗？' })

    // monitor-settings.json 只保存旧版可识别的开关数组。
    await settings.setOption('done', true)
    await settings.setOption('openAtLogin', true)
    expect(JSON.parse(await readFile(join(home, 'monitor-settings.json'), 'utf8'))).toEqual([])
    expect(JSON.parse(await readFile(join(home, 'monitor-options.json'), 'utf8'))).toEqual({ quota: false, done: true })
  } finally { host.dispose() }

  // 重启后仍读取 monitor-options.json，不受 monitor-settings.json 影响。
  const restarted = await standaloneFixture(home)
  try {
    expect((await restarted.bridge.settings!.get()).options).toEqual({ quota: false, done: true, openAtLogin: 'off' })
  } finally { restarted.dispose() }
})

it('monitor-options.json 损坏时回退默认值并计入 settingsFileDamaged，保存前备份原文件', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-damaged-options-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const optionsPath = join(home, 'monitor-options.json')
  await writeFile(optionsPath, '{"quota":"bad"}')
  const host = await standaloneFixture(home)
  try {
    const settings = host.bridge.settings!
    expect(await settings.get()).toMatchObject({
      options: { quota: true, done: false, openAtLogin: 'off' },
      settingsFileDamaged: true,
    })
    // 启动时不覆盖损坏文件。
    expect(await readFile(optionsPath, 'utf8')).toBe('{"quota":"bad"}')
    const updated = await settings.setOption('done', true)
    expect(updated.options).toEqual({ quota: true, done: true, openAtLogin: 'off' })
    expect(updated.settingsFileDamaged).toBeUndefined()
    const backups = (await readdir(home)).filter(file => file.startsWith('monitor-options.json.broken-'))
    expect(backups).toHaveLength(1)
    expect(await readFile(join(home, backups[0]!), 'utf8')).toBe('{"quota":"bad"}')
  } finally { host.dispose() }
})

it('setOption 严格校验参数，openAtLogin 按系统返回值映射且读取出错回退 off', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-set-option-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home, undefined, undefined, { loginItem: { status: 'requires-approval' } })
  try {
    const invokeSettings = host.handlers.get('monitor:settings')!
    expect((await host.bridge.settings!.get()).options.openAtLogin).toBe('needs-approval')
    expect((await host.bridge.settings!.setOption('openAtLogin', true)).options.openAtLogin).toBe('on')
    expect(host.setLoginItemSettings).toHaveBeenCalledWith({ openAtLogin: true })
    expect((await host.bridge.settings!.setOption('openAtLogin', false)).options.openAtLogin).toBe('off')

    host.getLoginItemSettings.mockImplementationOnce(() => { throw new Error('system error') })
    expect((await host.bridge.settings!.get()).options.openAtLogin).toBe('off')

    for (const bad of [
      ['setOption'],
      ['setOption', 'quota'],
      ['setOption', 'quota', 'yes'],
      ['setOption', 'unknown', true],
      ['setOption', 'approval', true],
      ['setOption', 'quota', true, 'extra'],
    ]) {
      await expect(invokeSettings(host.event, ...bad)).rejects.toThrow(/Invalid monitor option/u)
    }
    await expect(invokeSettings({ ...host.event, sender: {} }, 'setOption', 'quota', false)).rejects.toThrow(/Unauthorized/u)
  } finally { host.dispose() }
})

it('普通提醒在通知与菜单栏展示项目和摘要，摘要变化只重画菜单不重复通知，非法摘要拒绝整批', () => {
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  const now = Date.now()
  const discovered = new Map([['/tmp/a', { product: 'codex' }], ['/tmp/b', { product: 'claude' }]])
  // 合法 summary 清理控制字符；超过 60 码点或非字符串拒绝整批。
  expect(validateTrayIssues([{ sessionId: 'codex:/tmp/a', source: 'codex', kind: 'error', at: now, project: '项目甲', summary: '额度\n不足' }], discovered))
    .toEqual([{ sessionId: 'codex:/tmp/a', source: 'codex', kind: 'error', at: now, project: '项目甲', summary: '额度 不足' }])
  expect(validateTrayIssues([
    { sessionId: 'codex:/tmp/a', source: 'codex', kind: 'error', at: now, project: '项目甲', summary: '正常' },
    { sessionId: 'claude:/tmp/b', source: 'claude', kind: 'error', at: now, project: '项目乙', summary: '字'.repeat(61) },
  ], discovered)).toBeUndefined()
  expect(validateTrayIssues([
    { sessionId: 'codex:/tmp/a', source: 'codex', kind: 'error', at: now, project: '项目甲', summary: 123 },
  ], discovered)).toBeUndefined()

  const bar = mock.instances[0]!
  const menu = () => { bar.handlers['right-click']!(); return bar.menu! }
  tray.update([], healthy, ['codex:/tmp/a', 'claude:/tmp/b', 'antigravity:/tmp/c'])

  const ask = { sessionId: 'codex:/tmp/a', issueId: 'ask-1', source: 'codex', kind: 'approval', project: '支付服务', summary: '确认发布吗？', at: now } as const
  const err = { sessionId: 'claude:/tmp/b', issueId: 'err-1', source: 'claude', kind: 'error', project: '', summary: '额度不足', at: now } as const
  const plain = { sessionId: 'antigravity:/tmp/c', issueId: 'plain-1', source: 'antigravity', kind: 'error', project: '前端', at: now } as const
  tray.update([ask, err, plain], healthy, [ask.sessionId, err.sessionId, plain.sessionId])
  expect(mock.notifications).toEqual([
    { title: 'Codex · 支付服务', body: '等你处理：确认发布吗？' },
    { title: 'Claude Code', body: '出错了：额度不足' },
    { title: 'Antigravity · 前端', body: '出错了' },
  ])
  const labels = menu().map(item => item.label)
  expect(labels).toContain('Codex · 支付服务 · 等你处理：确认发布吗？')
  expect(labels).toContain('Claude Code · 出错：额度不足')
  expect(labels).toContain('Antigravity · 前端 · 出错 1')

  // 同一卡号的 summary 变化时重画菜单，但不重复发通知。
  tray.update([{ ...ask, summary: '改问另一个问题？' }, err, plain], healthy, [ask.sessionId, err.sessionId, plain.sessionId])
  expect(mock.notifications).toHaveLength(3)
  expect(menu().map(item => item.label)).toContain('Codex · 支付服务 · 等你处理：改问另一个问题？')

  // 同会话多条合并提醒：按类型分开写清等你处理与出错件数。
  const multiA = { sessionId: 'codex:/tmp/d', issueId: 'm1', source: 'codex', kind: 'approval', project: '后台', summary: '甲', at: now } as const
  const multiB = { sessionId: 'codex:/tmp/d', issueId: 'm2', source: 'codex', kind: 'error', project: '后台', summary: '乙', at: now + 1 } as const
  tray.update([multiA, multiB], healthy, [multiA.sessionId])
  expect(mock.notifications.at(-1)).toEqual({ title: 'Codex · 后台', body: '1 件等你处理 · 1 项出错' })
})

it('完成提醒校验、去重、启动前旧记录不报、开关打开不补发、前台与禁用助手不报，点击定位会话', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const start = Date.parse('2026-12-16T03:00:00Z')
  vi.setSystemTime(start)
  const discovered = new Map([['/tmp/s1', { product: 'codex' }], ['/tmp/s2', { product: 'claude' }]])
  expect(validateCompletions([
    { sessionId: 'codex:/tmp/s1', source: 'codex', project: '项目\n甲', at: start + 1000 },
    { sessionId: 'codex:/tmp/unknown', source: 'codex', project: '未知', at: start + 1000 },
    { sessionId: 'codex:/tmp/s1', source: 'claude', project: '错来源', at: start + 1000 },
    { sessionId: 'codex:/tmp/s1', source: 'codex', project: '未来', at: start + 5001 },
    { sessionId: 'codex:/tmp/s1', source: 'codex', project: '零', at: 0 },
  ], discovered, start)).toEqual([{ sessionId: 'codex:/tmp/s1', source: 'codex', project: '项目甲', at: start + 1000 }])
  expect(validateCompletions(Array(51).fill({ sessionId: 'codex:/tmp/s1', source: 'codex', project: '', at: start }), discovered, start)).toBeUndefined()

  let foreground = false
  const focus = vi.fn()
  const tray = new MonitorTray('/synthetic.png', vi.fn(), focus, vi.fn(), undefined, undefined, () => foreground)
  const done = (sessionId: string, source: 'codex' | 'claude', project: string, at: number) => ({ sessionId, source, project, at })

  // 默认关闭 done：记录 at 但不发通知，打开后不补发旧的。
  await tray.update([], healthy, ['codex:/tmp/s1'], [], new Set(), new Set(), undefined, undefined, [done('codex:/tmp/s1', 'codex', '监控台', start + 1000)])
  expect(mock.notifications).toHaveLength(0)
  tray.applySettings([], { done: true })
  await tray.update([], healthy, ['codex:/tmp/s1'], [], new Set(), new Set(), undefined, undefined, [done('codex:/tmp/s1', 'codex', '监控台', start + 1000)])
  expect(mock.notifications).toHaveLength(0)

  // 启动前结束的旧记录不报。
  await tray.update([], healthy, ['claude:/tmp/s2'], [], new Set(), new Set(), undefined, undefined, [done('claude:/tmp/s2', 'claude', '旧任务', start)])
  expect(mock.notifications).toHaveLength(0)

  // 新一轮完成发通知，同 at 不重复；点击通知定位该会话。
  await tray.update([], healthy, ['codex:/tmp/s1'], [], new Set(), new Set(), undefined, undefined, [done('codex:/tmp/s1', 'codex', '监控台', start + 20_000)])
  await tray.update([], healthy, ['codex:/tmp/s1'], [], new Set(), new Set(), undefined, undefined, [done('codex:/tmp/s1', 'codex', '监控台', start + 20_000)])
  expect(mock.notifications).toEqual([{ title: 'Codex · 监控台', body: '做完了' }])
  mock.noticeClicks.at(-1)!()
  expect(focus).toHaveBeenLastCalledWith({ sessionId: 'codex:/tmp/s1', whole: true })

  // 前台时不发，但记下 at；切到后台再上报同 at 不补发。
  foreground = true
  await tray.update([], healthy, ['codex:/tmp/s1'], [], new Set(), new Set(), undefined, undefined, [done('codex:/tmp/s1', 'codex', '监控台', start + 40_000)])
  expect(mock.notifications).toHaveLength(1)
  foreground = false
  await tray.update([], healthy, ['codex:/tmp/s1'], [], new Set(), new Set(), undefined, undefined, [done('codex:/tmp/s1', 'codex', '监控台', start + 40_000)])
  expect(mock.notifications).toHaveLength(1)

  // 助手被关闭显示时不发，且记下 at；重新开启后不补发。
  await tray.update([], healthy, ['claude:/tmp/s2'], ['claude'], new Set(), new Set(), undefined, undefined, [done('claude:/tmp/s2', 'claude', '', start + 40_000)])
  expect(mock.notifications).toHaveLength(1)
  await tray.update([], healthy, ['claude:/tmp/s2'], [], new Set(), new Set(), undefined, undefined, [done('claude:/tmp/s2', 'claude', '', start + 40_000)])
  expect(mock.notifications).toHaveLength(1)
  await tray.update([], healthy, ['claude:/tmp/s2'], [], new Set(), new Set(), undefined, undefined, [done('claude:/tmp/s2', 'claude', '', start + 60_000)])
  expect(mock.notifications.at(-1)).toEqual({ title: 'Claude Code', body: '做完了' })
})

it('做完提醒发出前复核日志，没通过时先不记，下一轮通过后补发一次；Antigravity 等过 10 秒补写时间再判断', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  tray.applySettings([], { done: true })
  const item = { sessionId: 'antigravity:/tmp/a', source: 'antigravity' as const, project: '前端', at: Date.now() + 1000 }
  const check = vi.fn(async () => false)
  const run = () => tray.update([], healthy, [item.sessionId], [], new Set(), new Set(), undefined, { check, current: () => true, deferChanges() {} }, [item])
  // 一次性运行的标记可能还没写出来：不复核也不发，并要求界面重报。
  expect(await run()).toBe(false)
  expect(check).not.toHaveBeenCalled()
  vi.setSystemTime(item.at + 10_000)
  expect(await run()).toBe(false)
  expect(mock.notifications).toHaveLength(0)
  check.mockResolvedValue(true)
  expect(await run()).toBe(true)
  expect(await run()).toBe(true)
  expect(mock.notifications).toEqual([{ title: 'Antigravity · 前端', body: '做完了' }])
  expect(check).toHaveBeenCalledTimes(2)
})

it('普通提醒的摘要遮住认证头里的凭据', () => {
  const [issue] = validateTrayIssues([{ sessionId: 'codex:/tmp/s1', source: 'codex', project: '', kind: 'approval', at: 1,
    summary: '要用 Authorization: Bearer EXAMPLE_TOKEN 吗？' }], new Map([['/tmp/s1', { product: 'codex' }]]))!
  expect(issue!.summary).toContain('[已隐藏]')
  expect(issue!.summary).not.toContain('EXAMPLE_TOKEN')
})

it('开机自动启动且菜单栏可用时不弹主窗口，首扫和后台轮询照常工作，点菜单栏或 Dock 后显示', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  const home = await mkdtemp(join(tmpdir(), 'dsh-login-launch-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const file = join(home, '.claude/projects/demo/one.jsonl')
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, '{}\n')

  const host = await standaloneFixture(home, () => { throw new Error('无文件监听') }, undefined, { loginItem: { wasOpenedAtLogin: true, openAtLogin: true, status: 'enabled' } })
  try {
    host.pageWindow.dispatchEvent(new Event('DOMContentLoaded'))
    host.window.webContents.emit('did-finish-load')
    host.window.emit('ready-to-show')
    expect(host.window.hidden).toBe(true)
    expect(host.pageDocument.documentElement.dataset.foreground).toBe('false')
    expect(host.pageDocument.documentElement.dataset.visible).toBe('false')

    // 未曾显示过的窗口首扫并按后台 10 秒保底轮询唤醒，提醒照常工作。
    const wake = vi.fn()
    const stop = host.bridge.subscribe(wake)
    const files = await host.bridge.files()
    expect(files).toHaveLength(1)
    expect(host.invoke).toHaveBeenLastCalledWith('monitor:files', [], true, undefined)
    await host.bridge.reportAttention([], healthy, [])
    await host.bridge.reportAttention([{
      sessionId: 'claude:' + file, source: 'claude', kind: 'error', project: '开机项目', summary: '会话超时', at: Date.now(),
    }], healthy, [])
    expect(host.notify).toHaveBeenCalledWith({ title: 'Claude Code · 开机项目', body: '出错了：会话超时' })
    vi.advanceTimersByTime(10_000)
    expect(wake).toHaveBeenCalledTimes(1)
    stop()

    // 点菜单栏或 Dock 或二次打开时显示窗口。
    host.app.emit('activate')
    expect(host.window.hidden).toBe(false)
    expect(host.pageDocument.documentElement.dataset.visible).toBe('true')
    host.window.hide()
    host.app.emit('second-instance')
    expect(host.window.hidden).toBe(false)
  } finally { host.dispose() }

  // 菜单栏创建失败时，即使 wasOpenedAtLogin 为真仍照常弹出主窗口。
  const noTray = await standaloneFixture(home, undefined, undefined, { loginItem: { wasOpenedAtLogin: true }, trayError: true })
  try {
    noTray.window.emit('ready-to-show')
    expect(noTray.window.hidden).toBe(false)
  } finally { noTray.dispose() }
})

it('菜单栏按等得最久优先混排中台、原生卡、回合末提问和立项，关注只数出错且按最新排', () => {
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  onTestFinished(() => tray.dispose())
  const now = Date.now()
  tray.setPending([{ id: 7, title: '中台较晚', createdAt: now - 30_000 }])
  tray.setCases([{ id: 'case-mid', key: 'committee:c1', title: '立项居中', at: now - 60_000 }, { id: 'case-old', key: 'committee:c2', title: '立项最早', at: now - 90_000 }])
  tray.update([
    { project: '服务', sessionId: 'codex:/a', issueId: 'n1', source: 'codex', kind: 'approval', nativeKind: 'question', question: '原生卡最晚', at: now - 10_000 },
    { project: '服务', sessionId: 'claude:/b', issueId: 'q1', source: 'claude', kind: 'approval', summary: '回合末无时间', at: now, timeRecorded: false },
    { project: '旧错', sessionId: 'codex:/e1', issueId: 'e1', source: 'codex', kind: 'error', summary: '旧错误', at: now - 50_000 },
    { project: '新错', sessionId: 'codex:/e2', issueId: 'e2', source: 'codex', kind: 'error', summary: '新错误', at: now - 5_000 },
  ], healthy, ['codex:/a', 'claude:/b', 'codex:/e1', 'codex:/e2'])
  const bar = mock.instances[0]!
  bar.handlers['right-click']!()
  expect(bar.title).toBe('等你处理 · 5 · 关注 2')
  const labels = bar.menu!.map(item => item.label).filter((label): label is string => Boolean(label))
  const waitSection = labels.slice(1, 6)
  expect(waitSection).toEqual([
    '立项最早',
    '立项居中',
    '中台较晚',
    'Codex · 服务 · 原生卡最晚',
    'Claude Code · 服务 · 等你处理：回合末无时间',
  ])
  const errSection = labels.slice(6, 8)
  expect(errSection).toEqual([
    'Codex · 新错 · 出错：新错误',
    'Codex · 旧错 · 出错：旧错误',
  ])
})

it('中途停下通知只由出错开关控制，四类正文与点开会话准确，额度到点再弹一次且各只弹一次', async () => {
  vi.useFakeTimers()
  const start = Date.parse('2026-04-10T12:00:00Z')
  vi.setSystemTime(start)
  const focus = vi.fn()
  const tray = new MonitorTray('/synthetic.png', vi.fn(), focus, vi.fn())
  onTestFinished(() => { tray.dispose(); vi.useRealTimers() })

  const resetsAt = start + 15 * 60_000
  const resetClock = formatLocalClock(resetsAt)
  const sessions = ['codex:/q1', 'codex:/q2', 'claude:/l1', 'claude:/o1', 'codex:/e1']
  // 先完成首扫基线。
  await tray.update([], healthy, sessions)

  // error 关着时不弹停下通知，但菜单栏仍把停下项算进「等你处理」，不同时算「关注」。
  tray.applySettings(['error'], { ...defaultOptions, done: false })
  const stoppedIssue = {
    project: '站点', sessionId: 'codex:/q1', issueId: 'failure:/q1:error:byte:10:0', source: 'codex' as const,
    kind: 'approval' as const, at: start + 1000, summary: `额度用完，${resetClock} 恢复`,
    stopped: { reason: 'quota' as const, resetsAt },
  }
  const stoppedCompletion = {
    sessionId: 'codex:/q1', source: 'codex' as const, project: '站点', at: start + 1000,
    stopped: { reason: 'quota' as const, resetsAt },
  }
  await tray.update([stoppedIssue], healthy, sessions, ['error'], new Set(), new Set(), undefined, undefined, [stoppedCompletion])
  expect(mock.notifications).toHaveLength(0)
  expect(mock.instances[0]!.title).toBe('等你处理 · 1')

  // 打开 error：同一次中断只弹一条新说法；点通知打开那个会话。
  tray.applySettings([], { ...defaultOptions, done: false })
  const batch = [
    { sessionId: 'codex:/q1', source: 'codex' as const, project: '站点', at: start + 2000, stopped: { reason: 'quota' as const, resetsAt } },
    { sessionId: 'codex:/q2', source: 'codex' as const, project: '后端', at: start + 2000, stopped: { reason: 'quota' as const } },
    { sessionId: 'claude:/l1', source: 'claude' as const, project: '脚本', at: start + 2000, stopped: { reason: 'signed-out' as const } },
    { sessionId: 'claude:/o1', source: 'claude' as const, project: '文档', at: start + 2000, stopped: { reason: 'offline' as const } },
    { sessionId: 'codex:/e1', source: 'codex' as const, project: '工具', at: start + 2000, stopped: { reason: 'error' as const } },
  ]
  const issueBatch = batch.map((item, i) => ({
    project: item.project, sessionId: item.sessionId, issueId: `failure:s${i}`, source: item.source,
    kind: 'approval' as const, at: item.at, stopped: item.stopped,
  }))
  await tray.update(issueBatch, healthy, sessions, [], new Set(), new Set(), undefined, undefined, batch)
  expect(mock.notifications).toEqual([
    { title: 'Codex · 站点', body: `没做完，停下了：额度用完，${resetClock} 恢复` },
    { title: 'Codex · 后端', body: '没做完，停下了：额度用完' },
    { title: 'Claude Code · 脚本', body: '没做完，停下了：需要重新登录' },
    { title: 'Claude Code · 文档', body: '没做完，停下了：网络断了' },
    { title: 'Codex · 工具', body: '没做完，停下了：服务出错' },
  ])
  // 点第一条通知打开对应会话。
  mock.noticeClicks[0]!()
  expect(focus).toHaveBeenCalledWith({ sessionId: 'codex:/q1', whole: true })
  // 同一批重复上报，第一条通知不会重复弹；同时开启 done 也不多弹。
  tray.applySettings([], { ...defaultOptions, done: true })
  await tray.update(issueBatch, healthy, sessions, [], new Set(), new Set(), undefined, undefined, batch)
  expect(mock.notifications).toHaveLength(5)
  expect(mock.instances[0]!.title).toBe('等你处理 · 5')

  // 到了恢复时间且会话还停着，再弹一次「额度恢复了，可以接着做」，且只弹一次。
  await vi.advanceTimersByTimeAsync(15 * 60_000)
  expect(mock.notifications).toHaveLength(6)
  expect(mock.notifications.at(-1)).toEqual({ title: 'Codex · 站点', body: STOPPED_RESET_NOTICE_BODY })
  await tray.update(issueBatch, healthy, sessions, [], new Set(), new Set(), undefined, undefined, batch)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(mock.notifications).toHaveLength(6)
})

it('只开着出错提醒、没开做完提醒：中途停下照样通知，正常做完不通知', async () => {
  const start = Date.now()
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  onTestFinished(() => tray.dispose())
  tray.applySettings([], { ...defaultOptions, done: false })
  const sessions = ['codex:/stop', 'claude:/ok']
  await tray.update([], healthy, sessions)
  await tray.update([], healthy, sessions, [], new Set(), new Set(), undefined, undefined, [
    { sessionId: 'codex:/stop', source: 'codex', project: '站点', at: start + 1000, stopped: { reason: 'offline' } },
    { sessionId: 'claude:/ok', source: 'claude', project: '脚本', at: start + 1000 },
  ])
  expect(mock.notifications).toEqual([{ title: 'Codex · 站点', body: '没做完，停下了：网络断了' }])
})

it('关掉出错或中途停下提醒、只开做完提醒：正常做完才通知，中途停下和额度恢复都不通知', async () => {
  vi.useFakeTimers()
  const start = Date.parse('2026-09-20T10:00:00')
  vi.setSystemTime(start)
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  onTestFinished(() => { tray.dispose(); vi.useRealTimers() })
  tray.applySettings(['error'], { ...defaultOptions, done: true })
  const sessions = ['codex:/stop', 'claude:/ok'], stopped = { reason: 'quota' as const, resetsAt: start + 5 * 60_000 }
  await tray.update([], healthy, sessions, ['error'])
  await tray.update([{ project: '站点', sessionId: 'codex:/stop', issueId: 'failure:/stop:error:byte:10:0', source: 'codex', kind: 'approval', at: start + 1000, stopped }],
    healthy, sessions, ['error'], new Set(), new Set(), undefined, undefined, [
      { sessionId: 'codex:/stop', source: 'codex', project: '站点', at: start + 1000, stopped },
      { sessionId: 'claude:/ok', source: 'claude', project: '脚本', at: start + 1000 },
    ])
  await vi.advanceTimersByTimeAsync(6 * 60_000)
  expect(mock.notifications).toEqual([{ title: 'Claude Code · 脚本', body: '做完了' }])
})

it('同一次失败先按出错弹过，判明是交互会话以后不再按中途停下弹一次', async () => {
  const at = Date.now() + 1000
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
  onTestFinished(() => tray.dispose())
  const issue = { project: '站点', sessionId: 'codex:/new', issueId: 'failure:/new:error:byte:10:0', source: 'codex' as const, kind: 'error' as const, at, summary: '需要登录' }
  await tray.update([], healthy, ['codex:/new'])
  await tray.update([issue], healthy, ['codex:/new'])
  expect(mock.notifications).toHaveLength(1)
  const stopped = { reason: 'signed-out' as const }
  const report = (when: number) => tray.update([{ ...issue, kind: 'approval', at: when, stopped }], healthy, ['codex:/new'], [], new Set(), new Set(), undefined, undefined,
    [{ sessionId: 'codex:/new', source: 'codex', project: '站点', at: when, stopped }])
  await report(at)
  expect(mock.notifications).toHaveLength(1)
  // 后来又停一次，是新的一次。
  await report(at + 1000)
  expect(mock.notifications).toHaveLength(2)
})

it('额度恢复时日志正好读不通：先不说，读通后还停着才说，已经接着跑完就不说', async () => {
  vi.useFakeTimers()
  onTestFinished(() => { vi.useRealTimers() })
  for (const still of [true, false]) {
    mock.notifications.length = 0
    const start = Date.now(), resetsAt = start + 60_000, id = 'codex:/q'
    const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn())
    await tray.update([], healthy, [id])
    const issue = { project: '站点', sessionId: id, issueId: 'failure:/q:error:byte:10:0', source: 'codex' as const, kind: 'approval' as const, at: start + 1, stopped: { reason: 'quota' as const, resetsAt } }
    await tray.update([issue], healthy, [id])
    await tray.update([], healthy, [id], [], new Set([id]))
    await vi.advanceTimersByTimeAsync(61_000)
    expect(mock.notifications).toEqual([])
    await tray.update(still ? [issue] : [], healthy, [id])
    expect(mock.notifications.map(({ body }) => body)).toEqual(still ? [STOPPED_RESET_NOTICE_BODY] : [])
    tray.dispose()
  }
})

it('额度恢复到点前已继续、应用当时没开或用户正在看监控台时，不弹恢复通知', async () => {
  vi.useFakeTimers()
  const start = Date.parse('2026-04-10T14:00:00Z')
  vi.setSystemTime(start)
  let foreground = false
  const tray = new MonitorTray('/synthetic.png', vi.fn(), vi.fn(), vi.fn(), undefined, undefined, () => foreground)
  onTestFinished(() => { tray.dispose(); vi.useRealTimers() })
  tray.applySettings([], { ...defaultOptions, done: true })
  const sessions = ['codex:/past', 'codex:/resumed', 'codex:/fg']
  await tray.update([], healthy, sessions)

  // 1. 到点时应用没开（resetsAt <= startedAt）：下次打开不补弹。
  await tray.update([{
    project: '旧项目', sessionId: 'codex:/past', issueId: 'failure:past', source: 'codex', kind: 'approval',
    at: start - 10_000, stopped: { reason: 'quota', resetsAt: start - 1000 },
  }], healthy, sessions, [], new Set(), new Set(), undefined, undefined, [{
    sessionId: 'codex:/past', source: 'codex', project: '旧项目', at: start - 10_000,
    stopped: { reason: 'quota', resetsAt: start - 1000 },
  }])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(mock.notifications).toHaveLength(0)

  // 2. 到点前会话已恢复（从停下列表消失）：到点不再弹。
  const resetA = Date.now() + 5 * 60_000
  await tray.update([{
    project: '恢复项目', sessionId: 'codex:/resumed', issueId: 'failure:r', source: 'codex', kind: 'approval',
    at: Date.now() + 1, stopped: { reason: 'quota', resetsAt: resetA },
  }], healthy, sessions, [], new Set(), new Set(), undefined, undefined, [{
    sessionId: 'codex:/resumed', source: 'codex', project: '恢复项目', at: Date.now() + 1,
    stopped: { reason: 'quota', resetsAt: resetA },
  }])
  expect(mock.notifications).toHaveLength(1)
  await tray.update([], healthy, sessions)
  await vi.advanceTimersByTimeAsync(6 * 60_000)
  expect(mock.notifications).toHaveLength(1)

  // 3. 到点时用户正在看监控台（foreground=true）：不弹恢复通知，之后切后台也不补弹。
  const resetB = Date.now() + 5 * 60_000
  await tray.update([{
    project: '前台项目', sessionId: 'codex:/fg', issueId: 'failure:fg', source: 'codex', kind: 'approval',
    at: Date.now() + 1, stopped: { reason: 'quota', resetsAt: resetB },
  }], healthy, sessions, [], new Set(), new Set(), undefined, undefined, [{
    sessionId: 'codex:/fg', source: 'codex', project: '前台项目', at: Date.now() + 1,
    stopped: { reason: 'quota', resetsAt: resetB },
  }])
  expect(mock.notifications).toHaveLength(2)
  foreground = true
  await vi.advanceTimersByTimeAsync(6 * 60_000)
  expect(mock.notifications).toHaveLength(2)
  foreground = false
  await vi.advanceTimersByTimeAsync(60_000)
  expect(mock.notifications).toHaveLength(2)
})

it('校验 completions 和 issues 里的 stopped 字段，非法结构直接拒收', () => {
  const known = new Map([['/tmp/a', { product: 'codex' }]])
  expect(validateCompletions([{ sessionId: 'codex:/tmp/a', source: 'codex', project: '示例', at: 1000, stopped: { reason: 'offline' } }], known)).toHaveLength(1)
  expect(validateCompletions([{ sessionId: 'codex:/tmp/a', source: 'codex', project: '示例', at: 1000, stopped: { reason: 'offline', resetsAt: 2000 } }], known)).toEqual([])
  expect(validateCompletions([{ sessionId: 'codex:/tmp/a', source: 'codex', project: '示例', at: 1000, stopped: { reason: 'unknown' } }], known)).toEqual([])
  expect(validateTrayIssues([{ sessionId: 'codex:/tmp/a', source: 'codex', project: '示例', kind: 'approval', at: 1000, stopped: { reason: 'quota', resetsAt: 2000 } }], known)).toHaveLength(1)
  expect(validateTrayIssues([{ sessionId: 'codex:/tmp/a', source: 'codex', project: '示例', kind: 'error', at: 1000, stopped: { reason: 'quota' } }], known)).toEqual([])
})

it('存设置和浮标位置时原来是链接也不写到别的文件里', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'monitor-write-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, '授权清单'), '原样')
  await symlink(join(dir, '授权清单'), join(dir, 'float.json'))
  writeSettings(join(dir, 'float.json'), { x: 1, y: 2 })
  expect(await readFile(join(dir, '授权清单'), 'utf8')).toBe('原样')
  expect(JSON.parse(await readFile(join(dir, 'float.json'), 'utf8'))).toEqual({ x: 1, y: 2 })
  expect((await readdir(dir)).length).toBe(2)
})
