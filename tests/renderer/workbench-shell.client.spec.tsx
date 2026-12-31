// @vitest-environment jsdom
/** Static desktop workbench shell: both columns, official composer host, and column resize. */
import { MarkdownDelegateProvider } from '../../src/renderer/primitives/markdown/MarkdownDelegate.tsx'
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi, onTestFinished } from 'vitest'
import type { WorkbenchShellProps, WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import type { WorkbenchView } from '../../src/renderer/workbench/activity.ts'
import type { MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { abbreviateConversation, createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { WorkbenchShell } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import { bookmarkFile, longQuestion, longRequest } from '../fixtures/conversation-wrappers.ts'

/** One chip of the single source filter. Its name carries the live status after the product name. */
function sourceFilter(name: string): HTMLElement {
  return within(screen.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: new RegExp(`^${name}( |$)`, 'u') })
}

const idle: WorkbenchView = {
  steps: [{ id: 'waiting', title: '', status: 'waiting' }],
  trace: [],
  files: [],
  file: null,
  sending: false,
  failed: false,
}

const t: WorkbenchText = (key, params) => {
  const template = zh[key]
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => name in params ? String(params[name]) : match)
}

function installPointerCapture(): void {
  const captured = new WeakMap<Element, number>()
  Element.prototype.setPointerCapture = function (this: Element, id: number) { captured.set(this, id) }
  Element.prototype.releasePointerCapture = function (this: Element) { captured.delete(this) }
  Element.prototype.hasPointerCapture = function (this: Element, id: number) { return captured.get(this) === id }
}

let shellWidth = 1440

afterEach(() => {
  shellWidth = 1440
  localStorage.removeItem('dsh-monitor-theme')
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function installMeasurement(): void {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({
    width: shellWidth, height: 800, top: 0, left: 0, right: shellWidth, bottom: 800, x: 0, y: 0, toJSON: () => ({}),
  }))
  class ResizeObserverStub {
    constructor(private readonly callback: ResizeObserverCallback) {}
    observe(): void { this.callback([], this as unknown as ResizeObserver) }
    unobserve(): void {}
    disconnect(): void {}
  }
  vi.stubGlobal('ResizeObserver', ResizeObserverStub)
}

it.each([
  ['看下 /Users/demo/项目/小店官网/src/price.ts 哪里算错', '看下 price.ts 哪里算错'], ['整理/Users/demo/Downloads/报表/', '整理报表'], ['~/bin/deploy 跑不起来', 'deploy 跑不起来'],
  // 普通文字、网址和标签里的斜杠不是路径。
  ['手机/桌面/平板都要改', '手机/桌面/平板都要改'], ['打开 https://a.cn/tmp/x', '打开 https://a.cn/tmp/x'], ['<command>/help</command>', '<command>/help</command>'],
])('会话名里的完整路径只留最后一段：%s', (text, expected) => {
  expect(abbreviateConversation(text)).toBe(expected)
})

describe('WorkbenchShell', () => {
  afterEach(() => { cleanup() })

  const renderSlot = ((name: string) => (
    name === 'workbench.composer' ? <div data-official-composer="" /> : null
  )) as WorkbenchShellProps['renderSlot']

  const SessionProvider: WorkbenchShellProps['SessionProvider'] = ({ children, empty, session }) => (
    <>{session === undefined ? empty?.() ?? null : children}</>
  )

  it('keeps detected processes separate from session logs and updates as they leave', () => {
    installMeasurement()
    let monitor: MonitorSnapshot = { sessions: [], running: 0, processes: { codex: [{ pid: 1, kind: 'cli' }], antigravity: [], claude: [{ pid: 2, kind: 'cli' }, { pid: 3, kind: 'cli' }] } }
    const props = () => <WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props())
    fireEvent.click(view.container.querySelector(`button[aria-label="${zh['rail.settings']}"]`)!)
    const row = (agent: string) => view.container.querySelector(`[data-monitor-region="settings"] [data-source="${agent}"]`)!
    expect(row('codex').textContent).toContain('检测到的进程 1')
    expect(row('codex').textContent).toContain(zh['monitor.sourceNoSessions'])
    // 一个进程也没有时不占一行。
    expect(row('antigravity').textContent).not.toContain('检测到的进程')
    expect(row('claude').textContent).toContain('检测到的进程 2')
    fireEvent.click(row('claude').querySelector('summary')!)
    expect(row('claude').textContent).toContain('编号\u00a02 · 命令行')
    monitor = { ...monitor, processes: { codex: [], antigravity: [{ pid: 4, kind: 'desktop' }], claude: [] } }
    view.rerender(props())
    expect(row('codex').textContent).not.toContain('检测到的进程')
    expect(row('antigravity').textContent).toContain('检测到的进程 1')
    monitor = { ...monitor, processes: null }
    view.rerender(props())
    expect(row('codex').textContent).toContain(zh['monitor.processUnavailable'])
  })

  it('marks the monitor shell', () => {
    installMeasurement()
    const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select({ running: 0, sessions: [] })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    expect(view.queryByRole('button', { name: zh['rail.graph'] })).toBeNull()
    expect(view.queryByRole('button', { name: zh['rail.branch'] })).toBeNull()
    expect(view.queryByRole('button', { name: zh['rail.metrics'] })).toBeNull()
    expect(document.querySelectorAll('[data-window-drag]')).toHaveLength(2)
    expect(document.querySelector('[data-dsh-workbench]')).not.toBeNull()
  })

  it('filters local Codex and Antigravity sessions inside the existing panes', () => {
    const monitor: MonitorSnapshot = {
      running: 1,
      sessions: [
        {
          id: 'ag:1', agent: 'antigravity', surface: 'app', title: '给 demo-app 加上本机文件监听',
          cwd: '/Projects/demo-app', startedAt: Date.now() - 2 * 60 * 60 * 1000, status: 'running',
          prompt: `给 demo-app 加上本机文件监听 ${'x'.repeat(120)}`,
          steps: [
            { id: 'read', at: 1, action: 'read', label: 'README.md', status: 'done' },
            { id: 'cmd', at: Date.now() - 5_000, action: 'command', label: 'npm test', status: 'done' },
            { id: 'later', at: Date.now() + 60_000, action: 'read', label: 'later', status: 'done' },
            { id: 'edit', at: 3, action: 'edit', label: 'src/sync/manifest.ts', status: 'done' },
            { id: 'write', at: 4, action: 'write', label: 'src/sync/watcher.ts', status: 'running' },
            { id: 'abs', at: 2, action: 'edit', label: '/Users/alice/Projects/demo/public/app.js', status: 'done' },
          ],
          files: [
            { path: 'src/sync/watcher.ts', name: 'watcher.ts', content: 'export const watcher = true\n', fresh: true, action: 'write', at: 4 },
            { path: '/', name: 'README', content: 'plain\n', fresh: false, action: 'write', at: 1 },
            { path: 'empty.ts', name: 'empty.ts', content: '', fresh: false, action: 'edit', at: 1 },
            {
              path: '/Users/alice/Projects/demo/public/app.js', name: 'app.js',
              content: 'export const app = 1\n', fresh: false, action: 'edit', at: 2,
            },
          ],
          reads: [{
            path: '/Users/alice/Projects/demo/public/app.js', name: 'app.js', content: 'export const before = 0\n',
          }],
        },
        {
          id: 'ag:cli', agent: 'antigravity', surface: 'cli', title: 'transcript_full.jsonl',
          cwd: '/var/notes.jsonl', startedAt: Date.now() - 60_000, status: 'error', prompt: '', steps: [], files: [],
        },
        {
          id: 'codex:exec', agent: 'codex', surface: 'exec', title: '命令行检查',
          cwd: '', startedAt: Date.now() - 2 * 60 * 60 * 1000, status: 'done', prompt: '',
          steps: [{ id: 'win', at: 1, action: 'read', label: 'C:\\src\\app.js', status: 'done' }],
          files: [{ path: 'C:\\src\\app.js', name: '', content: 'export const win = 1\n', fresh: false, action: 'edit', at: 1 }],
          reads: [{ path: 'C:\\src\\app.js', name: '', content: 'export const readwin = 1\n', at: 1 }],
        },
        {
          id: 'codex:1', agent: 'codex', surface: 'desktop', title: '为 demo-app 补充单元测试',
          cwd: '/Projects/demo-app', startedAt: Date.now() - 5 * 60 * 1000, status: 'done', prompt: '为 demo-app 补充单元测试',
          steps: [{ id: 'ed', at: Date.now(), action: 'edit', label: 'a.ts', status: 'running' }], files: [],
        },
        {
          id: 'codex:soon', agent: 'codex', surface: 'desktop', title: 'rollout-2026.jsonl',
          cwd: '/Projects/demo-book-tour01', startedAt: Date.now() + 10_000, status: 'done', prompt: '',
          steps: [], files: [], reads: [{ path: 'plain.ts', name: 'plain.ts', content: '' }],
        },
        {
          id: 'codex:child', agent: 'codex', surface: 'subagent', title: 'transcript_full.jsonl',
          cwd: '', startedAt: 3, status: 'running', prompt: '补齐类型\n更多', parentId: 'codex:1', steps: [], files: [],
        },
        {
          id: 'codex:bare', agent: 'codex', surface: 'desktop', title: '',
          cwd: '', startedAt: 1, status: 'done', prompt: '',
          steps: [{ id: 'slash', at: 1, action: 'read', label: '/', status: 'done' }], files: [],
        },
        {
          id: 'codex:named', agent: 'codex', surface: 'exec', title: 'demo-book-tour01',
          cwd: '/Users/alice/Projects/demo/中文示例/outputs/demo-book-tour01',
          startedAt: Date.now() - 1000, status: 'done',
          prompt: '/tmp/only.ts\n\nnotes.jsonl\ndemo-book-tour01\n给示例页面补上移动端预览',
          steps: [], files: [],
        },
        {
          id: 'codex:long', agent: 'codex', surface: 'exec', title: '<USER_REQUEST>',
          cwd: '/outputs/demo-book-tour01', startedAt: Date.now() - 4_000, status: 'done',
          prompt: longRequest,
          steps: [{ id: 'long-step', at: 9, action: 'edit', label: bookmarkFile, status: 'done' }],
          files: [],
        },
        {
          id: 'codex:childslug', agent: 'codex', surface: 'subagent', title: 'demo-book-tour01',
          cwd: '/outputs/demo-book-tour01', startedAt: Date.now() - 3_000, status: 'done',
          prompt: '', parentId: 'codex:long',
          steps: [{ id: 'child-step', at: 8, action: 'command', label: 'exec', status: 'done' }],
          files: [],
        },
        {
          id: 'codex:orphan', agent: 'codex', surface: 'subagent', title: 'demo-book-tour01',
          cwd: '/x/demo-book-tour01', startedAt: 2, status: 'done', prompt: '',
          parentId: 'codex:bare', steps: [], files: [],
        },
      ],
    }
    installPointerCapture()
    installMeasurement()
    const view = render(
      <WorkbenchShell
        t={t}
        useActivity={selector => selector(idle)}
        useMonitor={selector => selector(monitor)}
        sessionOf={() => undefined}
        SessionProvider={SessionProvider}
        renderSlot={renderSlot}
      />,
    )
    // 页头写当前这一页的名字，会话数不算子代理。
    expect(view.getByRole('heading', { level: 2, name: zh['monitor.overview'] })).toBeTruthy()
    expect(view.getByRole('button', { name: /^8 个会话/u })).toBeTruthy()
    expect(document.querySelector('[data-monitor-region="conversation"]')).toBeTruthy()
    expect(document.querySelector('[data-monitor-region="overview"] [data-monitor-region="activity"] [data-dispatch-wave] canvas')).not.toBeNull()
    expect(document.querySelector('[data-monitor-region="events"]')).not.toBeNull()
    expect(document.querySelector('[data-monitor-region="output"]')).toBeNull()
    const short = abbreviateConversation(longQuestion)
    expect(short).toHaveLength(24)
    expect(document.querySelector('[data-workbench-trace$=":child-step"]')?.textContent).toContain(short)
    expect(document.querySelector('[data-workbench-trace$=":child-step"]')?.textContent).not.toContain('<USER_REQUEST>')
    expect(document.querySelector('[data-workbench-trace$=":later"]')).toBeNull()
    expect(document.querySelector('[data-workbench-trace$=":cmd"]')?.textContent).toContain(zh['monitor.command'])
    expect(document.body.textContent).not.toContain('/Users/alice/Projects')
    fireEvent.click(sourceFilter(zh['monitor.codex']))
    expect(view.queryByRole('button', { name: /查看会话/u })).toBeNull()
    fireEvent.click(sourceFilter(zh['monitor.ag']))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '给 demo-app 加上本机文件监听' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /会话 ·/u })[0]!)
    expect(document.querySelector('[data-monitor-region="detail"]')).toBeNull()
    expect(view.getAllByText(t('monitor.chatLoading')).length).toBeGreaterThan(0)
    fireEvent.click(view.getByRole('button', { name: zh['monitor.returnAll'] }))
    fireEvent.change(view.getByRole('searchbox', { name: zh['monitor.search'] }), { target: { value: 'no-such-session' } })
    expect(view.getAllByText(zh['monitor.noMatches']).length).toBeGreaterThan(0)
    expect(view.queryByRole('button', { name: /查看会话/u })).toBeNull()
    fireEvent.change(view.getByRole('searchbox', { name: zh['monitor.search'] }), { target: { value: '' } })
    fireEvent.click(view.getByRole('button', { name: zh['monitor.all'] }))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'src/sync/watcher.ts' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /文件 ·/u })[0]!)
    const editor = view.getByLabelText(zh['editor.label'])
    // 收到的内容和改过的文件同时列着，不用来回切。
    const input = view.getByRole('article', { name: zh['monitor.input'] })
    expect(input.textContent).toContain('给 demo-app 加上本机文件监听')
    expect(input.textContent).toContain('export const before = 0')
    fireEvent.click(document.querySelector('[data-monitor-region="output"] [data-workbench-open-file="src/sync/watcher.ts"]') as Element)
    expect(editor.textContent).toContain('export const watcher = true')
    // 两张表头各写各的：收到的内容写从哪来，改过的写哪个文件；写完的文件不再标一句「已记录」。
    expect([input, document.querySelector('[data-monitor-region="output"]')!].map(node => node.querySelector('th:nth-child(2)')?.textContent)).toEqual([zh['monitor.col.from'], zh['monitor.col.file']])
    expect(editor.textContent).not.toContain('已记录')
    // 点开的代码能收起来，收起后光标回到清单里的那个文件。
    fireEvent.click(view.getByRole('button', { name: zh['monitor.previewClose'] }))
    expect(view.queryByRole('button', { name: zh['monitor.previewClose'] })).toBeNull()
    expect(document.activeElement?.getAttribute('data-workbench-open-file')).toBe('src/sync/watcher.ts')
    fireEvent.click(view.getByRole('button', { name: /返回总览/u }))
    expect(document.querySelector('[data-monitor-region="output"]')).toBeNull()
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'C:\\src' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /文件 ·/u })[0]!)
    const secondEditor = view.getByLabelText(zh['editor.label'])
    expect(secondEditor.textContent).not.toContain('export const watcher = true')
    const secondInput = view.getByRole('article', { name: zh['monitor.input'] })
    expect(secondInput.textContent).toContain('export const readwin = 1')
    expect(secondInput.textContent).not.toContain('export const before = 0')
    fireEvent.click(secondEditor.querySelector('[data-workbench-open-file]') as Element)
    expect(secondEditor.textContent).toContain('export const win = 1')
    expect(secondEditor.textContent).not.toContain('export const watcher = true')
    fireEvent.click(view.getByRole('button', { name: /返回总览/u }))
    fireEvent.click(view.getByRole('button', { name: zh['monitor.night'] }))
    expect(document.querySelector('[data-theme="night"]')).not.toBeNull()
    fireEvent.click(view.getByRole('button', { name: zh['monitor.day'] }))
    fireEvent.change(view.getByRole('searchbox', { name: zh['monitor.search'] }), { target: { value: '命令行' } })
    expect(document.querySelector('[data-workbench-composer]')).toBeNull()

  })

  it('counts sessions at the highest priority and shares the source filter with the conversation', () => {
    const now = 1_800_000_000_000
    vi.spyOn(Date, 'now').mockReturnValue(now)
    const base = { agent: 'codex', surface: 'cli', status: 'running', title: '测试', cwd: '', startedAt: now, prompt: '', files: [], steps: [] } as const
    const approval = { id: 'approve', kind: 'approval', at: now } as const
    const failure = { id: 'failed', kind: 'error', at: now } as const
    const monitor: MonitorSnapshot = { running: 4, sessions: [
      { ...base, id: 'c1', attentions: [failure, { ...failure, id: 'another' }] },
      { ...base, id: 'c2', status: 'error', attention: failure }, { ...base, id: 'c3' },
      { ...base, id: 'a1', agent: 'claude', attention: approval }, { ...base, id: 'a2', agent: 'claude' },
      { ...base, id: 'g1', agent: 'antigravity' }, { ...base, id: 'g2', agent: 'antigravity' },
      { ...base, id: 'old', agent: 'antigravity', startedAt: now - 4 * 60_000 },
    ] }
    const props = (value: MonitorSnapshot) => <WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select(value)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props(monitor))
    const bar = within(view.getByRole('group', { name: zh['monitor.filter'] }))
    expect(bar.getAllByRole('button').map(b => b.dataset.state)).toEqual(['running','running','running','running'])
    fireEvent.click(sourceFilter('Codex'))
    expect(view.getByRole('button', { name: '其他助手还有 1 件等你处理 · 看全部' })).toBeTruthy()
    fireEvent.click(sourceFilter('Claude Code'))
    expect(view.getByText('等你批准 · 只能在原窗口处理')).toBeTruthy()
    expect(sourceFilter('Claude Code').textContent).toContain('1')
    view.rerender(props({ running: 0, sessions: [] }))
    expect(sourceFilter('Claude Code').dataset.state).toBe('idle')
  })

  it('expires failures by the failure record even after a session rename, and keeps unresolved attention items', () => {
    const now = 1_800_000_000_000
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    const old = now - 2 * 60 * 60_000
    const draft = createDraft({ identity: '/rename.jsonl', path: '/rename.jsonl', product: 'claude' })
    ingestLines(draft, [
      { timestamp: old, type: 'assistant', entrypoint: 'sdk-cli', message: { content: [{ type: 'tool_use', name: 'Bash', id: 'cmd', input: { command: 'npm test' } }] } },
      { timestamp: old, type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'cmd', is_error: true }] } },
      { timestamp: old, type: 'result', subtype: 'error_during_execution', is_error: true },
      { timestamp: now, type: 'custom-title', customTitle: '改名后的会话' },
    ].map(row => JSON.stringify(row)).join('\n'), now)
    const failed = publishDrafts([draft], now).sessions[0]!
    expect(failed).toMatchObject({ title: '改名后的会话', status: 'error', lastRecordedAt: now, attention: { kind: 'error', at: old } })
    const active = { ...failed, id: 'active', title: '正在运行', status: 'running', activityAt: now, lastRecordedAt: now } as const
    const mount = (sessions: MonitorSnapshot['sessions']) => <WorkbenchShell t={t} useActivity={select => select(idle)}
      useMonitor={select => select({ running: 1, sessions })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(mount([failed, active]))
    const bar = within(view.getByRole('group', { name: zh['monitor.filter'] }))
    expect(sourceFilter('Claude Code').dataset.state).toBe('running')
    expect(view.getByText('出错 · 2')).toBeTruthy()

    const at = now - 30 * 60_000 + 1
    const recent = { ...failed, attentions: [
      { id: 'historical', kind: 'error' as const, at: old }, { id: 'recent', kind: 'error' as const, at },
    ] }
    const sessions = [recent, active]
    view.rerender(mount(sessions))
    expect(sourceFilter('Claude Code').dataset.state).toBe('running')
    expect(view.getByText('出错 · 2')).toBeTruthy()
    clock.mockReturnValue(now + 1)
    view.rerender(mount(sessions))
    expect(sourceFilter('Claude Code').dataset.state).toBe('running')
    expect(view.getByText('出错 · 2')).toBeTruthy()
  })

  it('keeps an unresolved approval through inferred inactivity until the parser clears the call', () => {
    const now = Date.now()
    const pending = { id: 'ask', agent: 'claude', surface: 'cli', status: 'unknown', title: '问题', cwd: '',
      startedAt: now - 7_200_000, prompt: '', files: [], steps: [], attentions: [{ id: 'q', kind: 'approval', at: now - 7_200_000 }] } as const
    const mount = (session: MonitorSnapshot['sessions'][number]) => <WorkbenchShell t={t} useActivity={select => select(idle)}
      useMonitor={select => select({ running: 0, sessions: [session] })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(mount(pending))
    expect(sourceFilter('Claude Code').querySelector('b')).toBeTruthy()
    expect(view.container.querySelector('[data-attention-menu] > summary')?.textContent).toBe('等你处理 · 1')
    view.rerender(mount({ ...pending, status: 'done' }))
    expect(sourceFilter('Claude Code').querySelector('b')).toBeTruthy()
    expect(view.container.querySelector('[data-attention-menu] > summary')?.textContent).toBe('等你处理 · 1')
    view.rerender(mount({ ...pending, attentions: [] }))
    expect(sourceFilter('Claude Code').querySelector('b')).toBeNull()
    expect(view.container.querySelector('[data-attention-menu]')).toBeNull()
  })

  it('调度中心装上时拿到当前数据，从设置回来后也是最新的', () => {
    const now = Date.now()
    const session = { id: 'c', agent: 'codex', surface: 'cli', status: 'running', title: '会话', cwd: '',
      startedAt: now, prompt: '', files: [], steps: [] } as const
    const mount = (sessions: MonitorSnapshot['sessions']) => <WorkbenchShell t={t} useActivity={select => select(idle)}
      useMonitor={select => select({ running: sessions.length, sessions, ready: true })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(mount([]))
    const wave = () => view.container.querySelector<HTMLElement>('[data-monitor-region="overview"] [data-monitor-region="activity"] [data-dispatch-wave]')
    const shown = () => JSON.parse(wave()!.dataset.dispatch!)
    const first = wave()
    view.rerender(mount([session]))
    expect(shown()).toMatchObject({ sessions: 1, active: 1 })
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    expect(wave()).toBeNull()
    view.rerender(mount([session, { ...session, id: 'a', agent: 'claude' }]))
    fireEvent.click(view.getByRole('button', { name: zh['monitor.overview'] }))
    expect(wave()).not.toBe(first)
    expect(shown()).toMatchObject({ sessions: 2, active: 2,
      sources: [{ count: 1, active: 1 }, { count: 0, active: 0 }, { count: 1, active: 1 }] })
    // 调度中心靠这份运行数决定动不动：任务结束后要变成 0。
    view.rerender(mount([{ ...session, status: 'done' }]))
    expect(shown()).toMatchObject({ sessions: 1, active: 0, sources: [{ count: 1, active: 0 }, { count: 0, active: 0 }, { count: 0, active: 0 }] })
  })

  it('页头写当前这一页的名字', () => {
    const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select({ running: 0, sessions: [] })} projectUsage={async () => null}
      sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    for (const name of [zh['usage.title'], zh['rail.settings'], zh['monitor.overview']]) {
      fireEvent.click(within(view.getByRole('navigation', { name: zh['rail.label'] })).getByRole('button', { name }))
      expect(view.getByRole('heading', { level: 2, name })).toBeTruthy()
    }
  })

  it('离开总览后调度中心卸下，不留排队的帧', () => {
    const cancel = vi.spyOn(window, 'cancelAnimationFrame')
    const request = vi.spyOn(window, 'requestAnimationFrame')
    const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)}
      useMonitor={select => select({ running: 0, sessions: [] })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    expect(view.container.querySelector('[data-dispatch-wave]')).not.toBeNull()
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    expect(view.container.querySelector('[data-dispatch-wave]')).toBeNull()
    // 没有东西在动时从头到尾不排帧；排过的都撤销了。
    expect(request.mock.calls.length).toBe(cancel.mock.calls.length)
  })

  it('uses the error step instead of a later successful step', () => {
    installPointerCapture()
    installMeasurement()
    const now = Date.now()
    const monitor: MonitorSnapshot = { running: 0, sessions: [{
      id: 'error', agent: 'claude', surface: 'cli', title: '检查测试', cwd: '', startedAt: now - 100000,
      status: 'error', prompt: '请检查测试', files: [], attention: { kind: 'error', at: now - 70000, stepId: 'fail' },
      steps: [
        { id: 'fail', at: now - 70000, action: 'command', label: 'npm test', status: 'error' },
        { id: 'after', at: now - 10000, action: 'read', label: 'notes.txt', status: 'done' },
      ],
    }] }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const focus = document.querySelector('[data-monitor-region="events"] details') as Element
    expect(focus.textContent).toContain('运行测试')
    expect(focus.textContent).not.toContain('notes.txt')
  })

  it('labels an error session without an error step as the latest recorded activity', () => {
    installPointerCapture()
    installMeasurement()
    const now = Date.now()
    const monitor: MonitorSnapshot = { running: 0, sessions: [{
      id: 'error-no-step', agent: 'claude', surface: 'cli', title: '检查测试', cwd: '', startedAt: now - 100000,
      status: 'error', prompt: '', files: [],
      steps: [{ id: 'read', at: now - 10000, action: 'read', label: 'notes.txt', status: 'done' }],
    }] }
    render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    expect(document.querySelector('[data-monitor-region="conversation"] details')).toBeNull()
    expect(document.querySelector('[data-monitor-region="events"]')?.textContent).toContain('notes.txt')
  })

  it('selects the session and file of a file hit and clears it on leaving the detail', () => {
    installPointerCapture()
    installMeasurement()
    const monitor: MonitorSnapshot = { running: 0, sessions: ['/one/shared', '/two/shared'].map((cwd, index) => ({
      id: `repo-${index}`, agent: 'codex' as const, surface: 'desktop' as const, title: `任务 ${index}`,
      cwd, startedAt: Date.now(), status: 'done' as const, prompt: '', steps: [],
      files: [{ path: `file-${index}.ts`, name: `file-${index}.ts`, content: 'demo', fresh: false, action: 'write' as const, at: Date.now() }],
    })) }
    const selections: unknown[] = []
    const listener = (event: Event) => selections.push((event as CustomEvent).detail)
    window.addEventListener('dsh:monitor-file-selected', listener)
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    expect(selections.at(-1)).toBeNull()
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'file-1.ts' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /文件 ·/u })[0]!)
    expect(selections.at(-1)).toEqual({ sessionId: 'repo-1', path: 'file-1.ts' })
    expect(view.container.querySelector('[data-dispatch-wave]')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    expect(selections.at(-1)).toBeNull()
    fireEvent.click(view.getByRole('button', { name: zh['monitor.overview'] }))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'file-0.ts' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /文件 ·/u })[0]!)
    expect(selections.at(-1)).toEqual({ sessionId: 'repo-0', path: 'file-0.ts' })
    fireEvent.click(view.getByRole('button', { name: /返回总览/u }))
    expect(selections.at(-1)).toBeNull()
    window.removeEventListener('dsh:monitor-file-selected', listener)
  })

  it('updates OPS counts for recorded steps, filters and expires old events', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))
    installPointerCapture()
    installMeasurement()
    const now = Date.now()
    let monitor: MonitorSnapshot = { running: 0, sessions: [{
      id: 'flow', agent: 'codex', surface: 'desktop', title: '活动流验证', cwd: '', startedAt: now - 100000,
      status: 'done', prompt: '', files: [], steps: [
        { id: 'old', at: now - 30 * 60_000 + 5000, action: 'read', label: 'old.txt', status: 'done' },
        { id: 'recent', at: now - 1000, action: 'read', label: 'new.txt', status: 'done' },
      ],
    }] }
    const props = () => <WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props())
    const count = () => document.querySelector('[data-monitor-region="activity"]')?.getAttribute('data-recorded-events')
    const frame = document.querySelector('[data-monitor-region="activity"] [data-dispatch-wave]') as HTMLElement
    expect(count()).toBe('2')
    view.rerender(props())
    expect(document.querySelector('[data-monitor-region="activity"] [data-dispatch-wave]')).toBe(frame)
    const session = monitor.sessions[0]!
    monitor = { ...monitor, sessions: [{ ...session, steps: [...session.steps,
      { id: 'new', at: now, action: 'command', label: 'build', status: 'done' },
      { id: 'same-second', at: now, action: 'write', label: 'summary.ts', status: 'done' },
    ] }] }
    view.rerender(props())
    expect(count()).toBe('4')
    const eventTimes = [...document.querySelectorAll('[data-monitor-region="events"] time')].map(item => item.textContent)
    // Newest first: the two steps recorded in the same second lead the list.
    expect(eventTimes[0]).toBe(eventTimes[1])
    expect(eventTimes[1]).not.toBe(eventTimes[2])
    expect(document.querySelectorAll('[data-monitor-region="events"] li')).toHaveLength(4)
    fireEvent.click(sourceFilter(zh['monitor.ag']))
    expect(count()).toBe('0')
    fireEvent.click(view.getByRole('button', { name: zh['monitor.all'] }))
    act(() => { vi.advanceTimersByTime(15_000) })
    expect(count()).toBe('3')
    cleanup()
    vi.useRealTimers()
  })

  it('filters the board from a usage card, back to all on a second click, and hides the card of a source switched off', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-01T12:00:00Z'), toFake: ['Date'] })
    installPointerCapture()
    installMeasurement()
    const now = Date.now()
    const session = (agent: 'codex' | 'claude', status: 'running' | 'done') => ({
      id: agent, agent, surface: 'cli' as const, title: `${agent} 会话`, cwd: '', startedAt: now - 60_000, status, prompt: '', files: [{ path: `${agent}.out`, name: `${agent}.out`, content: '', fresh: false, action: 'write' as const, at: now }],
      steps: [{ id: `${agent}-step`, at: now - 1000, action: 'read' as const, label: `${agent}.ts`, status: status === 'running' ? 'running' as const : 'done' as const }],
    })
    const monitor: MonitorSnapshot = { running: 1, sessions: [session('claude', 'running'), session('codex', 'done')],
      usage: { widgetUpdatedAt: now, codex: { quotas: [{ source: 'codexbar', observedAt: now, usedPercent: 10, windowMinutes: 10080, resetsAt: now + 86_400_000 }] } } }
    const settings = { get: vi.fn(async () => ({ version: '5.10.0', disabled: [] as const })), set: vi.fn(async () => ({ version: '5.10.0', disabled: ['antigravity'] as const })) }
    const view = await act(async () => render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} settingsBridge={settings} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />))
    const rail = view.getByRole('navigation', { name: zh['rail.label'] })
    const card = (agent: string) => rail.querySelector<HTMLButtonElement>(`button[data-agent="${agent}"]`)
    const events = () => [...document.querySelectorAll('[data-monitor-region="events"] [data-event-source]')].map(tag => tag.textContent).sort()
    expect([...rail.querySelectorAll('button[data-agent]')].map(button => button.getAttribute('data-agent'))).toEqual(['codex', 'antigravity', 'claude'])
    expect(card('claude')!.getAttribute('aria-label')).toContain('1 个会话运行中')
    expect(card('codex')!.getAttribute('aria-label')).toBe('Codex，5 小时额度未提供，本周额度剩余 90%，1 天后重置，0 个会话运行中')
    expect(events()).toEqual(['Claude Code', 'Codex'])

    fireEvent.click(card('codex')!)
    expect(card('codex')!.getAttribute('aria-pressed')).toBe('true')
    expect(sourceFilter(zh['monitor.codex']).getAttribute('aria-pressed')).toBe('true')
    expect(events()).toEqual(['Codex'])
    fireEvent.click(card('codex')!)
    expect(card('codex')!.getAttribute('aria-pressed')).toBe('false')
    expect(view.getByRole('button', { name: zh['monitor.all'] }).getAttribute('aria-pressed')).toBe('true')
    expect(events()).toHaveLength(2)

    fireEvent.click(card('claude')!)
    expect(sourceFilter(zh['monitor.claude']).getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(view.getByRole('button', { name: zh['monitor.all'] }))
    expect(card('claude')!.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(sourceFilter(zh['monitor.codex']))
    expect(card('codex')!.getAttribute('aria-pressed')).toBe('true')

    // From another page a card leads back to the overview it filters.
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    expect(document.querySelector('[data-monitor-region="source-status"]')).toBeNull()
    fireEvent.click(card('claude')!)
    expect(view.getByRole('button', { name: zh['monitor.overview'] }).getAttribute('aria-current')).toBe('page')
    expect(sourceFilter(zh['monitor.claude']).getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    await act(async () => { fireEvent.click(view.getByRole('switch', { name: t('monitor.showAgent', { agent: zh['monitor.ag'] }) })) })
    expect(card('antigravity')).toBeNull()
    expect(card('claude')!.firstElementChild!.firstElementChild!.textContent).toBe('Claude Code')

    // From a session's detail a card leaves the session and filters the overview.
    fireEvent.click(view.getByRole('button', { name: zh['monitor.overview'] }))
    fireEvent.change(view.getByRole('searchbox'), { target: { value: 'claude.out' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /文件 ·/u })[0]!)
    expect(document.querySelector('[data-monitor-region="detail"]')).not.toBeNull()
    fireEvent.click(card('codex')!)
    expect(document.querySelector('[data-monitor-region="detail"]')).toBeNull()
    expect(card('codex')!.getAttribute('aria-pressed')).toBe('true')
    vi.useRealTimers()
  })

  it('「全部」是最近半小时的一条时间线：按消息时间截，到点自己退出，翻着看时不动，提醒还在', () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })
    installMeasurement()
    const now = Date.now(), minute = 60_000
    const session = (id: string, agent: 'codex' | 'claude' | 'antigravity', minutes: number, extra = {}) => ({ id: agent + ':' + id, agent, surface: 'cli' as const, title: '任务' + id,
      cwd: '/demo/同一项目', startedAt: now - 36_000_000, lastRecordedAt: now - minutes * minute, status: 'done' as const, prompt: '', files: [], steps: [], ...extra })
    const conversation = (sessionId: string, ...rows: [string, number][]) => ({ sessionId, limited: false, messages: rows.map(([text, minutes]) => ({ id: text, role: 'assistant' as const, text, at: now - minutes * minute })) })
    const monitor: MonitorSnapshot = { running: 0, ready: true, sessions: [
      session('上午', 'codex', 370, { decisionMessage: { id: '上午说的，要继续吗？', role: 'assistant' as const, text: '上午说的，要继续吗？', at: now - 370 * minute } }),
      session('甲', 'claude', 1), session('乙', 'claude', 2)],
      conversations: { 'codex:上午': conversation('codex:上午', ['上午说的，要继续吗？', 370]), 'claude:甲': conversation('claude:甲', ['甲一小时前说的', 60], ['甲刚满说的', 29], ['甲刚说的', 1]), 'claude:乙': conversation('claude:乙', ['乙刚说的', 2]) } }
    const streams: string[][] = []
    const listener = (event: Event) => streams.push((event as CustomEvent<string[]>).detail)
    window.addEventListener('dsh:monitor-streams', listener)
    onTestFinished(() => window.removeEventListener('dsh:monitor-streams', listener))
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const log = () => view.getByRole('log')
    const reminder = () => view.container.querySelector('[data-monitor-region="conversation"]')!.textContent
    // 同一项目的两个会话交错，每段都写明是哪个会话。
    expect(log().textContent).toMatch(/任务甲.*甲刚说的.*任务乙.*乙刚说的.*任务甲.*甲刚满说的/u)
    expect(log().textContent).not.toMatch(/一小时前|上午/u)
    expect(reminder()).toContain('等你回答')
    expect(streams.at(-1)).toEqual(expect.arrayContaining(['claude:甲', 'claude:乙']))
    // 往下翻着看时，到点也不把正在看的抽走；回到最上面再收。
    log().scrollTop = 300
    fireEvent.scroll(log())
    act(() => { vi.advanceTimersByTime(35 * minute) })
    expect(log().textContent).toMatch(/甲刚说的.*乙刚说的.*甲刚满说的/u)
    expect(streams.at(-1)).toEqual(expect.arrayContaining(['claude:甲', 'claude:乙']))
    vi.setSystemTime(now + 3 * minute)
    log().scrollTop = 0
    fireEvent.scroll(log())
    expect(log().textContent).not.toContain('甲刚满说的')
    // 没有新消息，只是时间到了。
    act(() => { vi.advanceTimersByTime(26 * minute) })
    expect(log().textContent).toContain('甲刚说的')
    expect(log().textContent).not.toContain('乙刚说的')
    // 都没说话了，留最近的一个会话。
    act(() => { vi.advanceTimersByTime(10 * minute) })
    expect(log().textContent).toContain('甲刚说的')
    expect(reminder()).toContain('等你回答')
    // 单独看一家时能看到更早的。
    fireEvent.click(within(view.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: /^Codex/u }))
    expect(log().textContent).toContain('上午说的')
  })

  it('会话清单列出同一家的多个会话，点开较早的一个只看它的对话，搜索到会话也直达对话', () => {
    installPointerCapture()
    installMeasurement()
    const now = Date.now()
    const session = (id: string, minutes: number, extra = {}) => ({ id: 'codex:' + id, agent: 'codex' as const, surface: 'cli' as const, title: '任务' + id,
      cwd: '/demo/项目' + id, startedAt: now - 3_600_000, lastRecordedAt: now - minutes * 60_000, status: 'done' as const, prompt: '', files: [], steps: [], ...extra })
    const conversation = (id: string, ago = 0) => ({ sessionId: 'codex:' + id, limited: false, messages: [
      { id: id + '-早', role: 'assistant' as const, text: '较早回复' + id, at: now - ago - 900_000 }, { id: id + '-新', role: 'assistant' as const, text: '最新回复' + id + '，要继续吗？', at: now - ago - 600_000 }] })
    const monitor: MonitorSnapshot = { running: 0, ready: true, sessions: [session('旧', 30), session('新', 1), session('子', 2, { parentId: 'codex:新', surface: 'subagent' }), session('孤', 3, { surface: 'subagent' })],
      conversations: { 'codex:旧': conversation('旧', 1_800_000), 'codex:新': conversation('新') } }
    const streams: string[][] = []
    const listener = (event: Event) => streams.push((event as CustomEvent<string[]>).detail)
    window.addEventListener('dsh:monitor-streams', listener)
    onTestFinished(() => window.removeEventListener('dsh:monitor-streams', listener))
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const log = () => view.getByRole('log').textContent
    const picker = view.getByRole('button', { name: /^2 个会话/u })
    expect(log()).toContain('最新回复新')
    expect(log()).not.toContain('最新回复旧')
    fireEvent.click(picker)
    const rows = () => within(view.getByRole('region', { name: zh['monitor.sessionList'] })).getAllByRole('button')
    expect(rows().map(row => row.querySelector('strong')!.textContent)).toEqual(['任务新', '任务旧'])
    expect(rows()[1]!.textContent).toContain('项目旧')
    // 回合末提问也标出来，和菜单栏提醒一致。
    expect(rows()[1]!.querySelector('em')!.textContent).toBe(zh['monitor.sessionState.waiting'])
    expect(rows().map(row => row.dataset['agent'])).toEqual(['codex', 'codex'])
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(view.queryByRole('region', { name: zh['monitor.sessionList'] })).toBeNull()
    fireEvent.click(picker)
    fireEvent.click(rows()[1]!)
    expect(view.queryByRole('region', { name: zh['monitor.sessionList'] })).toBeNull()
    expect(streams.at(-1)).toContain('codex:旧')
    expect(view.getByText(t('monitor.focusSession', { title: '任务旧' }))).toBeTruthy()
    expect(log()).toMatch(/最新回复旧.*较早回复旧/u)
    // 能看完整步骤和输入，返回后仍是这个会话。
    fireEvent.click(view.getByRole('button', { name: zh['monitor.sessionDetail'] }))
    expect(view.queryByRole('log')).toBeNull()
    fireEvent.click(view.getByRole('button', { name: zh['monitor.focusOpen'] }))
    // 翻到旧内容后重新打开，从最新一条看起。
    view.getByRole('log').scrollTop = 300
    fireEvent.scroll(view.getByRole('log'))
    fireEvent.click(picker)
    fireEvent.click(rows()[1]!)
    expect(view.getByRole('log').scrollTop).toBe(0)
    expect(log()).not.toContain('最新回复新')
    fireEvent.click(picker)
    expect(rows()[1]!.getAttribute('aria-current')).toBe('true')
    fireEvent.pointerDown(document.body)
    expect(view.queryByRole('region', { name: zh['monitor.sessionList'] })).toBeNull()
    fireEvent.click(view.getByRole('button', { name: zh['monitor.returnAll'] }))
    expect(log()).toContain('最新回复新')
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '任务旧' } })
    fireEvent.click(picker)
    expect(view.queryByRole('region', { name: zh['monitor.searchResults'] })).toBeNull()
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '任务旧' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getByRole('button', { name: /会话 ·/u }))
    expect(log()).toContain('最新回复旧')
  })

  it('reserves a macOS titlebar band above the monitor mark', () => {
    const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
    expect(sheet).toContain('grid-template-columns: var(--mon-rail, 220px) minmax(0, 1fr)')
    // One gutter on every side; the window buttons sit in the rail card's top margin, where main.ts puts them.
    expect(sheet).toContain('padding: var(--dsh-monitor-band) var(--dsh-monitor-gutter) var(--dsh-monitor-gutter)')
    expect(sheet).toContain(".shell[data-monitor] .rail { padding-top: max(12px, var(--dsh-monitor-lights)); }")
    expect(sheet).toContain('--dsh-monitor-band: var(--dsh-frame-top-clearance, 48px); --dsh-monitor-lights: 0px;')
    expect(readFileSync('src/main/main.ts', 'utf8')).toContain('trafficLightPosition: { x: 26, y: 26 }')
    // The compact usage panel opens below the draggable band, and decorative marks are not read out.
    expect(sheet).toMatch(/html\[data-platform='darwin'\]:not\(\[data-fullscreen\]\)\) \.usagePanel \{\s*top: calc\(var\(--dsh-frame-top-clearance, 48px\) \+ 68px\)/u)
    expect(sheet).toContain("content: '■ ' / ''")
    expect(sheet).toContain("content: '▮ ' / ''")
    installPointerCapture()
    installMeasurement()
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector({ running: 0, sessions: [] })} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    expect(document.querySelector('[data-window-drag][aria-hidden="true"]')).not.toBeNull()
    const rail = view.getByRole('navigation', { name: zh['rail.label'] })
    expect([...rail.querySelectorAll('button[aria-label]')].slice(0, 2).map(button => button.getAttribute('aria-label'))).toEqual([zh['monitor.overview'], zh['rail.settings']])
  })

  it('shows the compact session count regardless of source', () => {
    installPointerCapture()
    installMeasurement()
    const only = (agent: 'codex' | 'antigravity'): MonitorSnapshot => ({
      running: 0,
      sessions: [{
        id: agent, agent, surface: 'desktop', title: 'solo', cwd: '', startedAt: 1,
        status: 'done', prompt: '', steps: [], files: [],
      }],
    })
    const codex = render(
      <WorkbenchShell
        t={t}
        useActivity={selector => selector(idle)}
        useMonitor={selector => selector(only('codex'))}
        sessionOf={() => undefined}
        SessionProvider={SessionProvider}
        renderSlot={renderSlot}
      />,
    )
    expect(codex.getByText('1 个会话')).toBeTruthy()
    codex.unmount()
    const antigravity = render(
      <WorkbenchShell
        t={t}
        useActivity={selector => selector(idle)}
        useMonitor={selector => selector(only('antigravity'))}
        sessionOf={() => undefined}
        SessionProvider={SessionProvider}
        renderSlot={renderSlot}
      />,
    )
    expect(antigravity.getByText('1 个会话')).toBeTruthy()
  })

  it('shows the empty copy when no local logs are listed', () => {
    installPointerCapture()
    installMeasurement()
    const view = render(
      <WorkbenchShell
        t={t}
        useActivity={selector => selector(idle)}
        useMonitor={selector => selector({ running: 0, sessions: [] })}
        sessionOf={() => undefined}
        SessionProvider={SessionProvider}
        renderSlot={renderSlot}
      />,
    )
    expect(view.getAllByText(zh['monitor.chatEmpty']).length).toBeGreaterThan(0)
    expect(document.querySelector('header[data-window-drag]')?.textContent).toContain('0 个会话')
    expect(document.querySelector('header[data-window-drag]')?.textContent).not.toContain('来自')
    expect(document.querySelector('[data-monitor-region="conversation"] details')).toBeNull()
    expect(document.querySelector('[data-monitor]')).not.toBeNull()
  })

  it('keeps selected chat isolated, newest first, and follows new messages at the top', () => {
    installPointerCapture()
    installMeasurement()
    const now = Date.now()
    const sessions = ['one', 'two'].map(id => ({ id, agent: 'codex' as const, surface: 'desktop' as const,
      title: `任务 ${id}`, cwd: '', startedAt: now, status: 'done' as const, prompt: '', steps: [], files: [] }))
    const messages = Array.from({ length: 400 }, (_, index) => ({ id: `m${index}`, role: 'assistant' as const, text: `消息 ${index}`, at: now }))
    let monitor: MonitorSnapshot = { running: 0, sessions, conversations: { ['one']: { sessionId: 'one', messages, limited: true } } }
    const props = () => <WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props())
    const log = view.getByRole('log', { name: zh['monitor.chat'] })
    monitor = { ...monitor, sessions: [sessions[0]!, sessions[1]!] }
    view.rerender(props())
    expect(log.firstElementChild?.textContent).toContain('消息 399')
    expect(log.lastElementChild?.textContent).toBe(zh['monitor.chatLimited'])
    let height = 1000
    Object.defineProperties(log, { scrollHeight: { configurable: true, get: () => height }, clientHeight: { configurable: true, get: () => 200 } })
    log.scrollTop = 300
    fireEvent.scroll(log)
    monitor = { ...monitor, conversations: { ['one']: { sessionId: 'one', messages: [...messages.slice(1), { id: 'new', role: 'assistant', text: '新消息', at: now + 1 }], limited: true } } }
    height = 1200
    view.rerender(props())
    expect(log.scrollTop).toBe(300)
    expect(log.firstElementChild?.textContent).toContain('新消息')
    const latest = view.getByRole('button', { name: '新内容 · 1 条 ↑' })
    expect(latest.compareDocumentPosition(log) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.click(latest)
    expect(log.scrollTop).toBe(0)
    expect(view.queryByRole('button', { name: /↑$/u })).toBeNull()
    height = 1400
    monitor = { ...monitor, conversations: { ['one']: { sessionId: 'one', messages: [...messages.slice(1), { id: 'newer', role: 'assistant', text: '更新的消息', at: now + 2 }], limited: true } } }
    view.rerender(props())
    expect(log.scrollTop).toBe(0)
    expect(log.firstElementChild?.textContent).toContain('更新的消息')
  })

  it('focuses only the matching turn and restores the original reading position', () => {
    installMeasurement()
    const scroll = vi.fn()
    Element.prototype.scrollIntoView = scroll
    const now = Date.now()
    const sessions: MonitorSnapshot['sessions'] = [
      { id: 'first', agent: 'codex', surface: 'desktop', title: '原会话', cwd: '', startedAt: now, status: 'done', prompt: '', files: [], steps: [] },
      { id: 'second', agent: 'claude', surface: 'cli', title: '失败会话', cwd: '', startedAt: now - 10000, status: 'error', prompt: '', files: [], attention: { kind: 'error', at: now - 1000, stepId: 'fail' }, steps: [{ id: 'fail', at: now - 1000, action: 'command', label: 'npm test', status: 'error' }] },
    ]
    const first = { sessionId: 'first', limited: false, messages: [{ id: 'first-msg', role: 'user' as const, text: '原始阅读', at: now - 5000 }] }
    const second = { sessionId: 'second', limited: false, messages: [
      { id: 'u1', role: 'user' as const, text: '问题一', at: now - 2000 },
      { id: 'u2', role: 'user' as const, text: '问题二', at: now - 500 },
      { id: 'a2', role: 'assistant' as const, text: '第二轮回复', at: now - 200 },
    ] }
    let monitor: MonitorSnapshot = { running: 0, sessions, conversations: { [first.sessionId]: first } }
    const props = () => <WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props())
    const log = view.getByRole('log', { name: zh['monitor.chat'] })
    Object.defineProperty(log, 'scrollHeight', { configurable: true, value: 2000 })
    Object.defineProperty(log, 'clientHeight', { configurable: true, value: 200 })
    log.scrollTop = 600; fireEvent.scroll(log)
    fireEvent.click(document.querySelector('[data-workbench-trace$=":fail"]') as Element)
    monitor = { ...monitor, conversations: { [second.sessionId]: second } }; view.rerender(props())
    expect(document.querySelectorAll('[data-focus-message="true"]')).toHaveLength(1)
    expect(document.querySelector('[data-focus-message="true"]')?.textContent).toContain('问题一')
    expect(view.getByText(zh['monitor.focused'])).toBeTruthy()
    // 单看一个会话，那句提示里没写是哪件事，标题就要留着。
    expect(log.querySelector('[data-title]')?.textContent).toBe('失败会话')
    const calls = scroll.mock.calls.length
    view.rerender(props()); view.rerender(props())
    expect(scroll).toHaveBeenCalledTimes(calls)
    fireEvent.click(view.getByRole('button', { name: zh['monitor.returnAll'] }))
    monitor = { ...monitor, conversations: { [first.sessionId]: first } }; view.rerender(props()); view.rerender(props())
    expect(log.scrollTop).toBe(600)
  })

  it('shows only a recorded past activity time in the header', () => {
    installMeasurement()
    const now = Date.now()
    let monitor: MonitorSnapshot = { running: 0, sessions: [{ id: 's', agent: 'codex', surface: 'desktop', title: '示例', cwd: '', startedAt: now - 3000, lastRecordedAt: now - 3000, status: 'done', prompt: '', files: [], steps: [] }] }
    const props = () => <WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props())
    expect(view.container.textContent).toContain('最近活动')
    expect(view.container.textContent).not.toContain('秒前更新')
    monitor = { ...monitor, sessions: [{ ...monitor.sessions[0]!, lastRecordedAt: now + 60000 }] }; view.rerender(props())
    expect(view.container.textContent).not.toContain('最近活动')
  })

  it('页面重载后的托盘定位早于日志首扫时，清单到达后定位', () => {
    installMeasurement()
    const now = Date.now()
    let monitor: MonitorSnapshot = { running: 0, ready: false, sessions: [] }
    const props = () => <WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props())
    act(() => window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: { sessionId: 's', at: now } })))
    monitor = { ...monitor, ready: true, sessions: [{ id: 's', agent: 'claude', surface: 'cli', title: '会话', cwd: '', startedAt: now,
      status: 'error', prompt: '', files: [], steps: [] }], conversations: { s: { sessionId: 's', limited: false,
      messages: [{ id: 'u', role: 'user', text: '要定位的问题', at: now - 1000 }] } } }
    view.rerender(props())
    expect(view.container.querySelector('[data-focus-message="true"]')?.textContent).toContain('要定位的问题')
  })

  it('counts and independently focuses multiple issues in one session', () => {
    installMeasurement()
    const now = Date.now()
    const attentions = [
      { id: 'approval:a', kind: 'approval' as const, at: now - 4000 },
      { id: 'failure:b', kind: 'error' as const, at: now - 1000, stepId: 'fail' },
    ]
    const monitor: MonitorSnapshot = { running: 0, sessions: [{ id: 's', agent: 'claude', surface: 'cli', title: '同一会话', cwd: '', startedAt: now - 10000, status: 'error', prompt: '', files: [], attention: attentions[1]!, attentions, steps: [{ id: 'fail', at: now - 1000, action: 'command', label: 'npm test', status: 'error' }] }], conversations: { ['s']: { sessionId: 's', limited: false, messages: [{ id: 'u1', role: 'user', text: '较早的问题', at: now - 5000 }, { id: 'u2', role: 'user', text: '较晚的问题', at: now - 2000 }] } } }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.click(view.getByText('等你处理 · 1 · 出错 1'))
    fireEvent.click(view.getByRole('button', { name: /同一会话 · 等你处理/u }))
    expect(document.querySelector('[data-focus-message="true"]')?.textContent).toContain('较早的问题')
    act(() => window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: { sessionId: 's', issueId: 'failure:b', stepId: 'fail', at: now - 1000 } })))
    expect(document.querySelector('[data-focus-message="true"]')?.textContent).toContain('较晚的问题')
  })

  it('会话详情里的步骤和文件都是最新的在最上面，和记录存的先后无关', () => {
    installMeasurement()
    const at = Date.now() - 60_000
    const step = (id: string, seconds: number) => ({ id, at: at + seconds * 1000, action: 'read' as const, label: `/demo/${id}.ts`, status: 'done' as const })
    const file = (name: string, seconds: number) => ({ path: `/demo/${name}`, name, at: at + seconds * 1000, content: '' })
    const monitor: MonitorSnapshot = { running: 0, sessions: [{ id: 's', agent: 'claude', surface: 'cli', title: '整理周报', cwd: '/demo', startedAt: at, status: 'completed', prompt: '',
      files: [file('早改的.ts', 5), file('晚改的.ts', 40)], steps: [step('最后', 30), step('最先', 10), step('中间', 20)] }] }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.change(view.getByRole('searchbox'), { target: { value: '晚改的' } })
    fireEvent.click(within(view.getByRole('region', { name: zh['monitor.searchResults'] })).getAllByRole('button', { name: /文件 ·/u })[0]!)
    const detail = document.querySelector('[data-monitor-region="detail"]')!
    expect([...detail.querySelectorAll('ol li > span')].map(item => item.textContent)).toEqual(['查看 最后.ts', '查看 中间.ts', '查看 最先.ts'])
    expect([...detail.querySelectorAll('[data-workbench-open-file]')].map(item => item.getAttribute('data-workbench-open-file'))).toEqual(['/demo/晚改的.ts', '/demo/早改的.ts'])
  })

  it('同一会话并存的批准逐张列出，同名会话的额度错误按各自的时间列出', () => {
    installMeasurement()
    const now = Date.now()
    const attentions = [{ id: 'approval:a', kind: 'approval' as const, at: now }, { id: 'approval:b', kind: 'approval' as const, at: now }, { id: 'approval:c', kind: 'approval' as const, at: now }]
    const session: MonitorSnapshot['sessions'][number] = { id: 's', agent: 'claude', surface: 'cli', title: '同一会话', cwd: '', startedAt: now, status: 'running', prompt: '', files: [], steps: [], attentions }
    const quota = (at: number) => ({ id: 'quota-' + at, kind: 'error' as const, label: '额度不足', at })
    const monitor: MonitorSnapshot = { running: 0, sessions: [{ ...session, attentions: [...attentions, quota(now), quota(now - 6000)] },
      { ...session, id: 'other', attentions: [quota(now - 2000)] }] }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.click(view.getByText('等你处理 · 3 · 出错 2'))
    const menu = within(view.getByText('等你处理 · 3 · 出错 2').closest('details')!)
    expect(menu.getAllByRole('button', { name: /同一会话 · 等你处理/u })).toHaveLength(3)
    expect(menu.getAllByRole('button', { name: /同一会话 · 额度不足/u }).map(button => button.textContent)).toEqual(
      [now, now - 2000].map(at => new Date(at).toLocaleTimeString('zh-CN', { hour12: false }) + ' · 同一会话 · 额度不足'))
  })

  it('does not guess the matching turn when the attention timestamp is missing', () => {
    installMeasurement()
    const monitor: MonitorSnapshot = { running: 0, sessions: [{ id: 'ask', agent: 'claude', surface: 'cli', title: '待答复', cwd: '', startedAt: Date.now(), status: 'running', prompt: '', files: [], steps: [], attention: { kind: 'approval', at: 0 } }],
      conversations: { ['ask']: { sessionId: 'ask', limited: false, messages: [{ id: 'u', role: 'user', text: '问题', at: Date.now() }] } } }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.click(view.container.querySelector('[data-attention-menu] > summary')!)
    fireEvent.click(view.getByRole('button', { name: /待答复 · 等你处理/u }))
    expect(view.getByText(zh['monitor.focusNoTime'])).toBeTruthy()
    expect(document.querySelector('[data-focus-message="true"]')).toBeNull()
  })

  it('opens an exact loaded reply from search and tray focus clears search and source filter', () => {
    installMeasurement()
    const now = Date.now()
    const messages = [{ id: 'reply', role: 'assistant' as const, text: '精准搜索的回复', at: now - 1000 }]
    const monitor: MonitorSnapshot = { running: 0, conversations: { ['s']: { sessionId: 's', messages, limited: false } }, sessions: [{ id: 's', agent: 'codex', surface: 'desktop', title: '目标', cwd: '', startedAt: now - 5000, status: 'error', prompt: '', attention: { kind: 'error', at: now - 1000, stepId: 'fail' }, files: [], steps: [{ id: 'fail', at: now - 1000, action: 'command', label: 'npm test', status: 'error' }] }] }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const input = view.getByRole('searchbox', { name: zh['monitor.search'] }) as HTMLInputElement
    fireEvent.change(input, { target: { value: '精准搜索' } })
    fireEvent.click(view.getByRole('button', { name: /回复 · 精准搜索的回复/u }))
    expect(input.value).toBe('')
    expect(document.querySelector('[data-focus-message="true"]')?.textContent).toContain('精准搜索的回复')
    fireEvent.change(input, { target: { value: '无结果' } })
    act(() => window.dispatchEvent(new CustomEvent('dsh:monitor-tray-focus', { detail: { sessionId: 's', stepId: 'fail' } })))
    expect(input.value).toBe('')
    expect(document.querySelector('[data-workbench-trace$=":fail"]')?.getAttribute('aria-current')).toBe('true')
  })

  it('调度中心只为新出现的记录冒尖峰，切换筛选和失焦期间的变化都不冒', () => {
    document.documentElement.dataset.visible = 'true'
    document.documentElement.dataset.foreground = 'true'
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
    installMeasurement()
    const now = Date.now()
    let monitor: MonitorSnapshot = { ready: true, running: 0, sessions: [
      { id: 'c', agent: 'codex', surface: 'desktop', title: 'C', cwd: '', startedAt: now, status: 'done', prompt: '', files: [], steps: [{ id: 'old', at: now, action: 'command', label: 'old', status: 'done' }] },
      { id: 'a', agent: 'antigravity', surface: 'app', title: 'A', cwd: '', startedAt: now, status: 'done', prompt: '', files: [], steps: [] },
    ] }
    const props = () => <WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />
    const view = render(props())
    const wave = view.container.querySelector<HTMLElement>('[data-dispatch-wave]')!
    const pulses = () => [Number(wave.dataset.pulses ?? 0), wave.dataset.pulseSources]
    // 装上时已有的记录只当作现状。
    expect(pulses()).toEqual([0, undefined])
    monitor = { ...monitor, sessions: monitor.sessions.map(session => ({ ...session, liveActivityCount: 1, steps: [...session.steps, { id: 'new', at: Date.now(), action: 'command' as const, label: 'new', status: 'done' as const }] })) }
    view.rerender(props())
    expect(pulses()).toEqual([2, '0,1'])
    fireEvent.click(sourceFilter(zh['monitor.codex']))
    expect(pulses()).toEqual([2, '0,1'])
    // 没有新记录、只有输出在增长，也算这一家有动静。
    monitor = { ...monitor, sessions: monitor.sessions.map(session => session.id === 'c' ? { ...session, liveActivityCount: 2 } : session) }
    view.rerender(props())
    expect(pulses()).toEqual([3, '0'])
    act(() => {
      document.documentElement.dataset.foreground = 'false'
      window.dispatchEvent(new Event('monitor-foreground'))
    })
    monitor = { ...monitor, sessions: monitor.sessions.map(session => ({ ...session, liveActivityCount: 3 })) }
    view.rerender(props())
    act(() => {
      document.documentElement.dataset.foreground = 'true'
      window.dispatchEvent(new Event('monitor-foreground'))
    })
    expect(pulses()).toEqual([3, '0'])
    // 只看 Codex 时 Antigravity 到了一条新记录：它进了基线，切回“全部”不算新的。
    monitor = { ...monitor, sessions: monitor.sessions.map(session => session.id === 'a' ? { ...session, steps: [...session.steps, { id: 'hidden', at: Date.now(), action: 'command' as const, label: 'x', status: 'done' as const }] } : session) }
    view.rerender(props())
    expect(pulses()).toEqual([3, '0'])
    fireEvent.click(sourceFilter(zh['monitor.all']))
    expect(pulses()).toEqual([3, '0'])
    vi.unstubAllGlobals()
    delete document.documentElement.dataset.visible
    delete document.documentElement.dataset.foreground
  })

  it('调度中心的等待文案、出错判定、标题和读数都和别处一致', () => {
    installMeasurement()
    const now = Date.now()
    const base = { surface: 'cli' as const, prompt: '', files: [], startedAt: now - 60_000 }
    const monitor: MonitorSnapshot = { ready: true, running: 0, processes: { codex: [{ pid: 7, busy: true, kind: 'cli' }], antigravity: [], claude: [] } as unknown as NonNullable<MonitorSnapshot['processes']>, sessions: [
      // 原生的“确认计划”不是批准。
      { ...base, id: 'plan', agent: 'claude', title: '定方案', cwd: '', status: 'running', steps: [],
        attentions: [{ id: 'approval:p', kind: 'approval', native: { kind: 'plan', questions: [] }, at: now - 5000 }] },
      // 状态是出错但没有当前的错误项（比如手动中止、早已过期）：不算出错。
      { ...base, id: 'aborted', agent: 'antigravity', title: '中止的', cwd: '', status: 'error', steps: [] },
      // 有错误项但日志没记时间：算出错，不写几点停下。没有标题时用目录名。
      { ...base, id: 'failed', agent: 'antigravity', title: '', cwd: '/tmp/项目甲', status: 'error',
        attentions: [{ id: 'failure:x', kind: 'error', at: now - 1000, timeRecorded: false }],
        steps: [{ id: 'r', at: now - 2000, action: 'read', label: '读取文件', status: 'done' }] },
    ] }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const wave = view.container.querySelector<HTMLElement>('[data-dispatch-wave]')!
    const error = wave.querySelector('[data-kind="error"]')!
    expect(error.querySelector('b')!.textContent).toBe('1')
    expect(error.textContent).toContain('项目甲')
    expect(error.textContent).not.toContain('中止的')
    expect(error.textContent).not.toMatch(/\d\d:\d\d/u)
    expect(view.container.querySelector('[data-attention-menu] > summary')?.textContent).toBe('等你处理 · 1 · 出错 1')
    // 没匹配到对话的进程计入总运行数，说明放在悬停提示里。
    const sources = wave.querySelector<HTMLElement>('[data-dispatch-sources]')!
    expect(sources.textContent).toBe('运行中 1')
    expect(sources.getAttribute('title')).toContain('其中 1 个没对上对话记录')
    // 日志没记文件名的步骤只写“查看文件”，时间带秒。
    fireEvent.click(view.getByRole('button', { name: '放大查看' }))
    // 平时不重复「等你处理」，放大了才写明是哪一件。
    const wait = view.getByRole('dialog', { name: '调度中心放大视图' }).querySelector('[data-kind="wait"]')!
    expect(wait.textContent).toContain('等你确认计划')
    expect(wait.textContent).not.toContain('等你批准')
    expect(wait.textContent).toContain('定方案')
    const recent = view.getByRole('region', { name: '最近记录' }).textContent!
    expect(recent).toContain('查看文件')
    expect(recent).not.toContain('读取文件')
    expect(recent).toMatch(/\d\d:\d\d:\d\d Antigravity/u)
  })

  it('opens the recorded session from ToolTrace by keyboard and pointer', () => {
    installPointerCapture()
    installMeasurement()
    const now = Date.now()
    const monitor: MonitorSnapshot = { running: 0, sessions: [{ id: 'event-session', agent: 'codex', surface: 'desktop', title: '事件目标', cwd: '', startedAt: now,
      status: 'done', prompt: '演示提问', files: [], steps: [{ id: 'event-one', at: now, action: 'command', label: 'npm test', status: 'error' }] }] }
    const view = render(<WorkbenchShell t={t} useActivity={selector => selector(idle)} useMonitor={selector => selector(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const event = document.querySelector('[data-workbench-trace$=":event-one"]') as HTMLElement
    expect(event.textContent).toContain('运行测试')
    fireEvent.keyDown(event, { key: 'Enter' })
    expect(document.querySelector('[data-monitor-region="overview"]')).not.toBeNull()
    expect(event.getAttribute('aria-current')).toBe('true')
    fireEvent.click(view.getByRole('button', { name: zh['monitor.returnAll'] }))
    fireEvent.click(document.querySelector('[data-workbench-trace$=":event-one"]') as Element)
    expect(document.querySelector('[data-workbench-trace$=":event-one"]')?.getAttribute('aria-current')).toBe('true')
  })

  it('keeps long issue lists collapsed and opens local settings with persistent appearance', () => {
    installMeasurement()
    const now=Date.now()
    const monitor: MonitorSnapshot = { running: 0, sessions: Array.from({ length: 32 }, (_, index) => ({
      id: 'session-' + index, agent: 'claude', surface: 'cli', title: '很长的合成任务标题'.repeat(12), cwd: '', startedAt: now,
      status: 'running', prompt: '', files: [], steps: [], attention: { id: 'approval', kind: 'approval', at: now - index },
    })) }
    const props=()=>({t,useActivity:(select:(value:WorkbenchView)=>unknown)=>select(idle),useMonitor:(select:(value:MonitorSnapshot)=>unknown)=>select(monitor),sessionOf:()=>undefined,SessionProvider,renderSlot}) as WorkbenchShellProps
    const view=render(<WorkbenchShell {...props()} />)
    const focus=document.querySelector('[data-monitor-region="events"]')!
    const more=focus.querySelector('details')!
    expect(more.hasAttribute('open')).toBe(false)
    expect(more.querySelectorAll('button')).toHaveLength(32)
    fireEvent.click(more.querySelector('summary')!)
    expect(more.hasAttribute('open')).toBe(true)
    fireEvent.keyDown(more,{key:'Escape'})
    expect(more.hasAttribute('open')).toBe(false)
    fireEvent.click(view.getByRole('button',{name:zh['rail.settings']}))
    expect(document.querySelector('[data-monitor-region="settings"]')).toBeTruthy()
    fireEvent.click(view.getAllByRole('button',{name:zh['monitor.night']}).at(-1)!)
    expect(localStorage.getItem('dsh-monitor-theme')).toBe('night')
    fireEvent.click(view.getByRole('button',{name:zh['monitor.overview']}))
    expect(document.querySelector('[data-monitor-region="conversation"]')).toBeTruthy()
    expect(document.querySelector('[data-theme="night"]')).toBeTruthy()
    view.unmount()
    const reopened=render(<WorkbenchShell {...props()} />)
    expect(reopened.container.querySelector('[data-theme="night"]')).toBeTruthy()
  })

  it('groups parallel tool work under the conversation and expands the matching result', () => {
    installMeasurement()
    const now = Date.now()
    const monitor: MonitorSnapshot = { running: 0, sessions: [{ id: 's', agent: 'codex', surface: 'cli', title: '合成任务', cwd: '', startedAt: now, status: 'error', prompt: '', files: [], steps: [] }], conversations: { ['s']: { sessionId: 's', limited: false, messages: [
      { id: 'user', role: 'user', text: '请检查', at: now },
      { id: 'a', role: 'tool', kind: 'call', callId: 'a', toolName: 'exec_command', text: '{"cmd":"npm test"}', at: now },
      { id: 'b', role: 'tool', kind: 'call', callId: 'b', toolName: 'exec_command', text: '{"cmd":"npm lint"}', at: now },
      { id: 'rb', role: 'tool', kind: 'result', callId: 'b', text: 'lint ok', status: 'done', at: now },
      { id: 'ra', role: 'tool', kind: 'result', callId: 'a', text: 'Process exited with code 1\nOutput:\nassertion failed', status: 'error', at: now },
      { id: 'assistant', role: 'assistant', text: '已定位问题', at: now },
    ] } } }
    const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const group = view.getByText(/执行了 2 步/u).closest('details')!
    expect(group.open).toBe(false)
    // Folded to one line that says a step failed; only the failed step is named under it.
    expect(group.querySelector('summary > span')?.textContent).toBe('执行了 2 步 · 1 步出错')
    expect(group.querySelector('summary')?.textContent).not.toContain('npm test')
    expect(group.querySelector('summary')?.textContent).not.toContain('assertion failed')
    expect(group.querySelector('summary')?.textContent).not.toContain('npm lint')
    expect([...view.getByRole('log').children].map(row => row.getAttribute('data-stream-id'))).toEqual(['s#assistant', 's#user', 's#a'])
    fireEvent.click(group.querySelector('summary')!)
    const tool = group.querySelector('details')!
    fireEvent.click(tool.querySelector('summary')!)
    expect(tool.textContent).toContain('assertion failed')
    expect(tool.textContent).not.toContain('lint ok')
  })

  it('focuses a searched tool result inside its expanded work group', () => {
    installMeasurement()
    const now = Date.now()
    const messages = [
      { id: 'a', role: 'tool' as const, kind: 'call' as const, callId: 'a', toolName: 'exec_command', text: '{"cmd":"npm test"}', at: now },
      { id: 'r', role: 'tool' as const, kind: 'result' as const, callId: 'a', text: '唯一的合成回执', at: now },
    ]
    const monitor: MonitorSnapshot = { running: 0, conversations: { ['s']: { sessionId: 's', limited: false, messages } }, sessions: [{ id: 's', agent: 'codex', surface: 'cli', title: '合成任务', cwd: '', startedAt: now, status: 'done', prompt: '', files: [], steps: [] }] }
    const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.change(view.getByRole('searchbox', { name: zh['monitor.search'] }), { target: { value: '唯一的合成回执' } })
    fireEvent.click(view.getByRole('button', { name: /工具记录 · 唯一的合成回执/u }))
    const target = document.querySelector('[data-focus-message="true"]') as HTMLDetailsElement
    expect(target.open).toBe(true)
    expect(target.parentElement?.closest('details')?.open).toBe(true)
    expect(target.textContent).toContain('唯一的合成回执')
  })

  it('limits a large closed activity group and separates fenced code from prose', () => {
    installMeasurement()
    const now = Date.now()
    const calls = Array.from({ length: 100 }, (_, n) => ({ id: `c${n}`, role: 'tool' as const, kind: 'call' as const, callId: `c${n}`, toolName: 'Bash', text: JSON.stringify({ cmd: `cmd-${n}` }), at: now }))
    const messages = [...calls, { id: 'r', role: 'tool' as const, kind: 'result' as const, callId: 'c99', status: 'error' as const, text: 'Process exited with code 1\nOutput:\n失败', at: now }, { id: 'answer', role: 'assistant' as const, text: '这里是说明\n```ts\nconst x = 1\n```\n这是结论', at: now }]
    const monitor: MonitorSnapshot = { running: 0, conversations: { ['s']: { sessionId: 's', limited: false, messages } }, sessions: [{ id: 's', agent: 'codex', surface: 'cli', title: '合成', cwd: '', startedAt: now, status: 'done', prompt: '', files: [], steps: [] }] }
    const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select(monitor)} sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const group = view.getByText(/执行了 100 步/u).closest('details')!
    const summary = group.querySelector('summary')!
    expect(summary.querySelector('span')?.textContent).toBe('执行了 100 步 · 1 步出错')
    expect(summary.textContent).not.toContain('cmd-99')
    expect(summary.textContent).not.toContain('cmd-50')
    expect(group.querySelectorAll('details')).toHaveLength(100)
    const answer = view.getByText('这里是说明').closest('article')!
    expect(answer.querySelector('pre')?.textContent).toContain('const x = 1')
    expect(answer.querySelector('p')?.textContent).toContain('这里是说明')
    expect(answer.querySelector('pre')?.textContent).not.toContain('这里是说明')
  })

  it('offers an honest standalone Harness entry and reports launch failure', async () => {
    installMeasurement()
    const openHarness = vi.fn().mockResolvedValue(false)
    const view = render(<WorkbenchShell t={t} useActivity={select => select(idle)} useMonitor={select => select({ running: 0, sessions: [] })} sessionOf={() => undefined} installations={{ harness: true, assistantExecutable: true }} openHarness={openHarness} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    fireEvent.click(view.getByRole('button', { name: zh['rail.settings'] }))
    expect(view.getByText(zh['monitor.harnessHelp'])).toBeTruthy()
    fireEvent.click(view.getByRole('button', { name: zh['monitor.harnessOpen'] }))
    expect((await view.findByRole('alert')).textContent).toContain(zh['monitor.harnessUnavailable'])
    expect(openHarness).toHaveBeenCalledOnce()
  })

  it('放大的调度中心按 Esc 或“返回监控”关闭，焦点和筛选都还在', () => {
    installMeasurement()
    const now=Date.now()
    const monitor:MonitorSnapshot={running:0,sessions:[{id:'s',agent:'codex',surface:'cli',title:'合成会话',cwd:'',startedAt:now,status:'done',prompt:'',files:[],steps:[]}]}
    const view=render(<WorkbenchShell t={t} useActivity={select=>select(idle)} useMonitor={select=>select(monitor)} sessionOf={()=>undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} />)
    const filter=sourceFilter('Codex');fireEvent.click(filter)
    const wave=view.container.querySelector('[data-dispatch-wave]')
    const expand=view.getByRole('button',{name:'放大查看'});fireEvent.click(expand)
    const dialog=view.getByRole('dialog',{name:'调度中心放大视图'})
    expect(document.activeElement).toBe(view.getByRole('button',{name:'返回监控'}))
    expect(dialog.hasAttribute('data-window-drag-exclude')).toBe(true)
    // 放大只是换个框，面板本身不重装，波形接着走。
    expect(dialog.querySelector('[data-dispatch-wave]')).toBe(wave)
    fireEvent.click(view.getByRole('button',{name:'返回监控'}))
    expect(view.queryByRole('dialog')).toBeNull();expect(document.activeElement).toBe(expand);expect(filter.getAttribute('aria-pressed')).toBe('true')
    expect(view.container.querySelector('[data-dispatch-wave]')).toBe(wave)
    fireEvent.click(expand);fireEvent.keyDown(window,{key:'Escape'})
    expect(view.queryByRole('dialog')).toBeNull();expect(document.activeElement).toBe(expand)
  })

})

it('三家目录和程序都缺失才显示安装引导，官方链接交给系统浏览器', () => {
  installMeasurement()
  const open = vi.fn()
  const health: MonitorSnapshot['health'] = { codex: { status: 'missing' }, claude: { status: 'missing' }, antigravity: { status: 'missing' } }
  const page = (assistantExecutable: boolean, statuses = health) => <MarkdownDelegateProvider openExternalLink={open}>
    <WorkbenchShell t={t} useActivity={select => select(idle)} sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null}
      installations={{ harness: false, assistantExecutable }} useMonitor={select => select({ sessions: [], running: 0, health: statuses })} />
  </MarkdownDelegateProvider>
  const view = render(page(false))
  expect(view.getByText(zh['monitor.onboardingTitle'])).toBeTruthy()
  expect(view.getByText(zh['monitor.onboardingBody'])).toBeTruthy()
  for (const [name, url] of [['安装 Codex', 'https://github.com/openai/codex'], ['安装 Claude Code', 'https://claude.com/claude-code'], ['安装 Antigravity', 'https://antigravity.google']]) {
    fireEvent.click(view.getByRole('link', { name }))
    expect(open).toHaveBeenLastCalledWith(url)
  }
  for (const agent of ['codex', 'claude', 'antigravity']) {
    view.rerender(page(false, { ...health, [agent]: { status: 'ok' } }))
    expect(view.getByText(zh['monitor.chatEmpty'])).toBeTruthy()
    expect(view.queryByRole('link')).toBeNull()
  }
  view.rerender(page(true))
  expect(view.getByText(zh['monitor.chatEmpty'])).toBeTruthy()
})
