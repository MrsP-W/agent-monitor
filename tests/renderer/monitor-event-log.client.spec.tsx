// @vitest-environment jsdom
import { createDraft, ingestLines, publishDrafts } from '../../src/renderer/workbench/monitor/parse.ts'
import { createEventActivity } from '../../src/renderer/workbench/monitor/event-view.ts'
import { commandDescription, recentTotals, RECENT_MS } from '../../src/renderer/workbench/monitor/events.ts'
import { readFileSync } from 'node:fs'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { WorkbenchShell, type WorkbenchText } from '../../src/renderer/workbench/WorkbenchShell.tsx'
import css from '../../src/renderer/workbench/WorkbenchShell.module.css'
import { zh } from '../../src/renderer/workbench/locales/workbench.ts'
import { agentKey, dispatchSources } from '../../src/renderer/workbench/MonitorSettings.tsx'
import type { MonitorSession, MonitorSnapshot, MonitorStep } from '../../src/renderer/workbench/monitor/model.ts'

const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/gu, (match, name: string) => String(params?.[name] ?? match))
const activity = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const longCommand = `grep -c ${'建议 '.repeat(200)}review.log`

function session(agent: MonitorSession['agent'], steps: MonitorStep[]): MonitorSession {
  return { id: agent, agent, surface: 'cli', status: steps.some(step => step.status === 'running') ? 'running' : 'done', title: `${agent} 会话`, cwd: '', startedAt: 1, prompt: '', files: [], steps }
}

function mount(snapshot: MonitorSnapshot) {
  const shell = (value: MonitorSnapshot) => <WorkbenchShell t={t} useMonitor={select => select(value)}
    useActivity={select => select(activity)}
    sessionOf={() => undefined} SessionProvider={({ children }) => <>{children}</>} renderSlot={() => null} />
  const view = render(shell(snapshot))
  return { ...view, publish: (value: MonitorSnapshot) => view.rerender(shell(value)) }
}

/** Stub the system setting. The returned function flips it and notifies listeners, as the system does. */
function reducedMotion(reduced: boolean) {
  // 只有“减少动态效果”这个查询会变；其他查询（如像素密度）的监听不该被叫到，和浏览器一致。
  const listeners = new Set<() => void>()
  vi.stubGlobal('matchMedia', (query: string) => {
    const motion = query.includes('prefers-reduced-motion')
    return {
      get matches() { return reduced && motion },
      addEventListener: (_type: string, listener: () => void) => { if (motion) listeners.add(listener) },
      removeEventListener: (_type: string, listener: () => void) => { if (motion) listeners.delete(listener) },
    }
  })
  return (value: boolean) => { reduced = value; act(() => { for (const listener of [...listeners]) listener() }) }
}

const row = (id: string) => document.querySelector(`[data-monitor-region="events"] [data-workbench-trace="${id}"]`)!
const scopeTicks = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.filter(([, delay]) => delay === 70)

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  localStorage.clear()
  localStorage.setItem('dsh-monitor-side-view', 'events')
})

it('shows running and failed beside the clamped detail, outside the text that gets cut', () => {
  vi.spyOn(Date, 'now').mockReturnValue(100)
  mount({ running: 1, sessions: [session('codex', [
    { id: 'done', at: 10, action: 'read', label: 'README.md', status: 'done' },
    { id: 'fail', at: 20, action: 'command', label: 'pnpm build', status: 'error' },
    { id: 'run', at: 30, action: 'command', label: longCommand, status: 'running' },
  ])] })
  for (const [id, label] of [['codex:run', zh['monitor.lane.running']], ['codex:fail', zh['monitor.error']]] as const) {
    const state = row(id).querySelector('[data-event-state]')!
    expect(state.textContent).toBe(label)
    // 状态和说明同一行，但不在会被截断的那一段里；会话名和出处在自己那一格。
    const detail = state.parentElement!.querySelector('.' + css.eventDetail)!
    expect(detail.contains(state)).toBe(false)
    expect(detail.textContent).not.toContain(label)
    expect(state.parentElement!.querySelector('[data-event-source]')).toBeNull()
  }
  expect(row('codex:run').textContent).toContain('搜索文件内容')
  const item = within(row('codex:run').closest('li')!)
  expect(item.queryByText(longCommand)).toBeNull()
  fireEvent.click(item.getByRole('button', { name: '看原命令' }))
  expect(item.getByText(longCommand.trim()).tagName).toBe('PRE')
  fireEvent.click(item.getByRole('button', { name: '收起' }))
  expect(item.queryByText(longCommand)).toBeNull()
  expect(row('codex:done').querySelector('[data-event-state]')).toBeNull()
  expect(row('codex:fail').closest('li')!.getAttribute('data-status')).toBe('error')
  expect(row('codex:run').closest('li')!.getAttribute('data-status')).toBe('running')
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  expect(sheet).toMatch(/\.eventBody\s*\{[^}]*white-space: nowrap;/u)
  expect(sheet).toMatch(/\.eventState\s*\{[^}]*flex: none;/u)
})

it.each([
  ['ps -A', '查看运行中的程序'], ['ps -o %cpu,rss', '查看资源占用'],
  ['cat', '查看文件'], ["head -n 2 '/tmp/my report.txt'", '查看 my report.txt'],
  ['top -l 1 | grep GPU', '查看资源占用'], ['grep -R query .', '搜索文件内容'],
  ['pnpm run test', '运行测试'], ['/bin/zsh -lc "cat README.md"', '查看 README.md'],
  ['osascript -e script', '运行 AppleScript'], ['/usr/bin/custom-tool arg', '运行 custom-tool'],
])('describes %s by its executable', (command, expected) => {
  expect(commandDescription(command)).toBe(expected)
})

it.each([
  ['cd /demo/shop && pnpm vitest run a.spec.ts', '运行测试'], ['cd "/demo/a b"; git status --short', '查看改动状态'],
  ['export CI=1; TOKEN=$(cat t) pnpm typecheck', '检查类型'], ['# 先看改动\nset -e\ngit -C /demo/shop commit -m x', '提交改动'],
  ['ROOT=/demo\ncd $ROOT\npnpm build', '打包'], ['pnpm install --frozen-lockfile', '安装依赖'], ['git stash list', '运行 git'],
  ['A=1 B="2 3" node --test', '运行测试'], ['FILES=(a b)\nls $FILES', '列出文件'],
  // 只有准备、没有后文时，照样写出这一步本身；变量的值不写出来，里面可能有密钥。
  ['cd /demo/shop', '切换目录'], ['TOKEN=abc123', '设置变量'], ['sleep 5', '等待'],
  ['echo ---; mkdir -p out && timeout 60 npx tsc --noEmit', '检查类型'],
])('跳过进目录、设变量这些准备，说后面真正在做的事：%s', (command, expected) => {
  expect(commandDescription(command)).toBe(expected)
})

it.each([
  ["python3 - <<'E'\nprint(1)\nE", '运行一段脚本'], ['python3 -c "print(1)"', '运行一段脚本'], ['python3 -B /demo/tools/report.py --week', '运行 report.py'],
  ['node scripts/release.mjs', '运行 release.mjs'], ['bash "/demo/a b/check.sh"', '运行 check.sh'], ['python3 -m unittest', '运行测试'],
  ['for f in *.ts; do echo $f; done', '循环处理'], ['if [ -f a ]; then cat a; fi', '运行一段脚本'], ['greet() { echo hi; }; greet', '运行一段脚本'],
  ["sed -i '' s/a/b/ x.ts", '修改文件'], ["sed -n '1,20p' src/a.ts", '查看 a.ts'], ['pnpm dev', '启动服务'], ['pnpm run check:types', '运行 check:types'], ['pnpm exec electron .', '运行 electron'],
])('脚本、包管理器和改文件说清在做什么：%s', (command, expected) => {
  expect(commandDescription(command)).toBe(expected)
})

it('读不懂的长命令也立刻有结果，不会把界面卡住', () => {
  const started = performance.now()
  for (const command of ['A=' + '$(a)'.repeat(900) + '|x', 'cd ' + 'a '.repeat(1900) + '|', 'A="' + 'x'.repeat(3900), 'A=1 '.repeat(900), 'cd "a" '.repeat(500) + '(', '#\n'.repeat(1900), '$((('.repeat(900)]) commandDescription(command)
  expect(performance.now() - started).toBeLessThan(1000)
})

it('命令自带说明时事件写说明，没有时按命令写；说明变了也跟着变', () => {
  vi.spyOn(Date, 'now').mockReturnValue(10_000)
  const draft = createDraft({ identity: '/demo', product: 'claude', path: '/demo' })
  const call = (id: string, input: object) => JSON.stringify({ type: 'assistant', timestamp: 9000, cwd: '/demo', message: { id: 'm', content: [{ type: 'tool_use', id, name: 'Bash', input }] } })
  const read = (...lines: string[]) => { ingestLines(draft, lines.map(line => line + '\n').join(''), 10_000); return publishDrafts([draft], 10_000).sessions }
  const before = read(call('a', { command: 'cd /demo && pnpm vitest run', description: '跑一遍登录页的测试' }), call('b', { command: 'cd /demo && git diff' }))
  expect(before[0]!.steps.map(step => step.note)).toEqual(['跑一遍登录页的测试', undefined])
  const view = mount({ running: 0, sessions: before })
  const shown = () => [...document.querySelectorAll('[data-monitor-region="events"] .' + css.eventDetail)].map(item => item.textContent)
  expect(shown()).toEqual(expect.arrayContaining(['跑一遍登录页的测试', '查看改动']))
  const after = read(call('a', { command: 'cd /demo && pnpm vitest run', description: '跑全部测试' }))
  expect(after[0]).not.toBe(before[0])
  view.publish({ running: 0, sessions: after })
  expect(shown()).toEqual(expect.arrayContaining(['跑全部测试', '查看改动']))
})

it.each(['day', 'night'])('keeps the command toggle and wrapping text in the description column (%s)', theme => {
  localStorage.setItem('dsh-monitor-theme', theme)
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  const style = document.createElement('style')
  style.textContent = readFileSync('src/renderer/theme/workbench-hud.css', 'utf8') +
    sheet.replace(/\.([a-zA-Z][\w-]*)/gu, (_, name: string) => '.' + (css[name] ?? name))
  document.head.append(style)
  try {
    const file = { path: 'result.txt', name: 'result.txt', content: '', fresh: false, action: 'write' as const, at: 10 }
    mount({ running: 0, sessions: [{ ...session('codex', [{ id: 'cmd', at: 10, action: 'command', label: longCommand, status: 'done' }]), files: [file] }] })
    const event = row('codex:cmd')
    const listItem = event.closest('li')!
    const toggle = within(listItem).getByRole('button', { name: '看原命令' })
    fireEvent.click(toggle)
    const original = within(listItem).getByText(longCommand.trim())
    expect(event.getAttribute('aria-current')).toBeNull()
    expect(original.parentElement).toBe(toggle.parentElement)
    expect(toggle.parentElement!.parentElement).toBe(listItem)
    expect(getComputedStyle(event).gridTemplateColumns).toBe('subgrid')
    // jsdom 不认 grid-area 的两段写法，直接看样式文件。
    expect(event.querySelector('.' + css.eventBody)).not.toBeNull()
    expect(sheet).toMatch(/\.eventBody\s*\{ grid-area: 1 \/ description;/u)
    expect(getComputedStyle(original).gridColumn).toBe('description / -1')
    expect(getComputedStyle(original).whiteSpace).toBe('pre-wrap')
    expect(getComputedStyle(original).overflowWrap).toBe('anywhere')
    const shellStyle = getComputedStyle(document.querySelector('[data-dsh-workbench]')!)
    // jsdom returns the inherited var() expression; resolve it against the active theme.
    const color = (el: HTMLElement) => getComputedStyle(el).color.replace(/var\((--[\w-]+)\)/gu,
      (_, token: string) => shellStyle.getPropertyValue(token)).replace(/\s/gu, '')
    expect(color(original)).toBe(theme === 'day' ? 'rgb(19,19,19)' : 'rgb(236,235,230)')
    expect(color(toggle)).toBe(theme === 'day' ? 'rgb(98,95,89)' : 'rgb(150,147,140)')
    // 步骤一律从左边排起，名字单独占一行，步骤文字、「看原命令」「×2」紧挨在一起；栏窄到 460 以内，「看原命令」另起一行。
    expect(sheet).toMatch(/^\.eventRow \{[^}]*14px \[description\] minmax\(0, max-content\) \[command\] auto \[more\] auto minmax\(0, 1fr\)/mu)
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'result.txt' } })
    fireEvent.click(within(screen.getByRole('region', { name: zh['monitor.searchResults'] })).getByRole('button', { name: /文件 ·/u }))
    const detail = within(document.querySelector<HTMLElement>('[data-monitor-region="detail"]')!)
    const detailToggle = detail.getByRole('button', { name: '看原命令' })
    fireEvent.click(detailToggle)
    const detailRow = within(detailToggle.closest('li')!)
    expect(getComputedStyle(detailRow.getByText('搜索文件内容')).gridColumn).toBe('description')
    expect(getComputedStyle(detailRow.getByText(longCommand.trim()).parentElement!).gridColumn).toBe('description')
  } finally { style.remove() }
})

it('names, orders and colours every source as the dispatch center does', () => {
  vi.spyOn(Date, 'now').mockReturnValue(100)
  mount({ running: 0, sessions: dispatchSources.map((agent, index) =>
    session(agent, [{ id: 'step', at: 10 + index, action: 'read', label: 'a.ts', status: 'done' }])) })
  const dispatch = [...document.querySelectorAll('[data-dispatch-wave] section > header > [data-agent]')]
  expect(dispatch.map(item => item.getAttribute('data-agent'))).toEqual(dispatchSources)
  for (const [index, agent] of dispatchSources.entries()) {
    const name = zh[agentKey(agent)]
    expect(dispatch[index]!.textContent).toBe(`${name} 1`)
    expect(row(`${agent}:step`).querySelector('[data-event-source]')!.textContent, '事件里的出处要和调度中心用同一个名字，不带编号').toBe(name)
    // 颜色跟着 data-agent 走，两边认的是同一个。
    expect(row(`${agent}:step`).closest('li')!.getAttribute('data-agent')).toBe(agent)
  }
})

it('连着几条是同一个会话时，名字、项目和出处只写一次；说明后面写文件在哪个目录', () => {
  vi.spyOn(Date, 'now').mockReturnValue(100)
  const step = (id: string, at: number, label: string): MonitorStep => ({ id, at, action: 'edit', label, status: 'done' })
  mount({ running: 0, sessions: [
    { ...session('codex', [step('one', 10, '/work/shop/src/styles/theme.css'), step('two', 20, '/work/shop/README.md'), step('four', 40, '/elsewhere/notes.md')]), cwd: '/work/shop' },
    session('claude', [step('three', 30, 'b.ts')]),
  ] })
  const text = (id: string, part: string) => row(id).querySelector('.' + part)?.textContent
  expect(['codex:four', 'claude:three', 'codex:two', 'codex:one'].map(id => text(id, css.eventSession!))).toEqual(['codex 会话', 'claude 会话', 'codex 会话', undefined])
  expect(text('codex:two', css.eventProject!)).toBe('shop')
  expect(row('codex:one').querySelector('[data-event-source]')).toBeNull()
  expect(row('codex:one').getAttribute('title'), '省掉名字的那几行，鼠标停上去仍能看到是哪个会话').toBe('codex 会话')
  expect(text('codex:one', css.eventDetail!)).toBe('编辑 theme.css')
  expect(text('codex:one', css.eventPlace!)).toBe('src/styles')
  // 就在项目最外层的文件不用写目录。
  expect(text('codex:two', css.eventPlace!)).toBeUndefined()
})

it('事件标题旁写近 30 分钟做了几步、改了几个文件、出错几次；没有就不写', () => {
  const now = 10_000_000
  vi.spyOn(Date, 'now').mockReturnValue(now)
  const step = (id: string, ago: number, more: Partial<MonitorStep> = {}): MonitorStep => ({ id, at: now - ago, action: 'edit', label: 'a.ts', status: 'done', ...more })
  const steps = [step('old', RECENT_MS), step('a', 3000), step('b', 2000), step('c', 1000, { label: 'b.ts' }), step('d', 500, { action: 'read', status: 'error' })]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  expect(document.querySelector('[data-monitor-region="events"] .' + css.cardHint)!.textContent).toBe('过程中报错 1 次 · 近 30 分钟 4 步 · 改了 2 个文件')
  view.unmount()
  mount({ running: 0, sessions: [session('codex', [step('old', RECENT_MS)])] })
  expect(document.querySelector('[data-monitor-region="events"] .' + css.cardHint)).toBeNull()
  // 活动图和这一行数的是同一批步骤；格子对齐到整半分钟，时间往前走时整排左移。
  const events = steps.map(item => ({ session: session('codex', steps), step: item }))
  expect(recentTotals(events, now)).toEqual({ steps: 4, files: 2, errors: 1 })
  // 主会话和它开的子代理改同一个文件只算一个，日志写的是相对路径还是完整路径都一样；不同项目里同名的文件分开算。
  const edited = (id: string, cwd: string, label: string) => ({ session: { ...session('codex', []), id, cwd }, step: step(id, 10, { label }) })
  expect(recentTotals([edited('main', '/work/shop', 'src/a.ts'), edited('child', '/work/shop', '/work/shop/src/a.ts'), edited('other', '/work/blog', 'src/a.ts')], now).files).toBe(2)
  const chart = createEventActivity(), catalog = [session('codex', steps)]
  const slots = chart(catalog, new Set(['codex']), 'all', dispatchSources, now).activity
  expect(slots).toHaveLength(60)
  expect(slots.reduce((n, slot) => n + slot.counts[0]!, 0)).toBe(4)
  expect(slots.reduce((n, slot) => n + slot.errors, 0)).toBe(1)
  const later = chart(catalog, new Set(['codex']), 'all', dispatchSources, now + 30_000).activity
  expect(later.slice(0, -1)).toEqual(slots.slice(1))
})

it('keeps the scope trace still and prints nothing in when reduced motion is requested', () => {
  vi.useFakeTimers({ now: 100 })
  const timers = vi.spyOn(window, 'setInterval')
  const first: MonitorStep = { id: 'one', at: 10, action: 'read', label: 'a.ts', status: 'done' }
  const next: MonitorStep = { id: 'two', at: 20, action: 'read', label: 'b.ts', status: 'running' }

  reducedMotion(false)
  const stops = vi.spyOn(window, 'clearInterval')
  const moving = mount({ running: 0, sessions: [session('codex', [first])] })
  const path = document.querySelector('[data-monitor-region="events"] svg path')!
  const still = path.getAttribute('d')
  // No event has arrived: the trace is a still line and no timer runs.
  act(() => { vi.advanceTimersByTime(2000) })
  expect(scopeTicks(timers), '示波线平时不能开定时器，只在新事件到来时启动').toHaveLength(0)
  expect(path.getAttribute('d')).toBe(still)
  moving.publish({ running: 1, sessions: [session('codex', [first, next])] })
  expect(scopeTicks(timers)).toHaveLength(1)
  act(() => { vi.advanceTimersByTime(140) })
  expect(path.getAttribute('d')).not.toBe(still)
  expect(row('codex:two').closest('li')!.hasAttribute('data-enter')).toBe(true)
  expect(row('codex:one').closest('li')!.hasAttribute('data-enter')).toBe(false)
  act(() => { vi.advanceTimersByTime(1300) })
  expect(row('codex:two').closest('li')!.hasAttribute('data-enter')).toBe(false)
  // The jump has died away: its timer is cleared and the trace rests again.
  act(() => { vi.advanceTimersByTime(1000) })
  const timer = timers.mock.results[timers.mock.calls.findIndex(([, delay]) => delay === 70)]!.value as unknown
  expect(stops.mock.calls.some(([id]) => id === timer), '示波线跳动衰减完要清掉定时器').toBe(true)
  const rested = path.getAttribute('d')
  act(() => { vi.advanceTimersByTime(2000) })
  expect(path.getAttribute('d')).toBe(rested)
  expect(scopeTicks(timers)).toHaveLength(1)
  moving.unmount()
  timers.mockClear()

  reducedMotion(true)
  mount({ running: 0, sessions: [session('codex', [first])] })
  expect(scopeTicks(timers)).toHaveLength(0)
  const frozen = document.querySelector('[data-monitor-region="events"] svg path')!
  const drawn = frozen.getAttribute('d')
  expect(drawn).toMatch(/^M/u)
  act(() => { vi.advanceTimersByTime(1000) })
  expect(frozen.getAttribute('d')).toBe(drawn)
})

it('记录连续到来时扫光和示波线 30 秒内只动一次，每条新记录仍逐行印出', () => {
  vi.useFakeTimers({ now: 100 })
  const timers = vi.spyOn(window, 'setInterval')
  reducedMotion(false)
  const steps: MonitorStep[] = [{ id: 's0', at: 10, action: 'read', label: 'a.ts', status: 'done' }]
  const view = mount({ running: 1, sessions: [session('codex', steps)] })
  const band = () => document.querySelector('[data-monitor-region="events"] .' + css.eventBand)
  const arrive = () => {
    steps.push({ id: 's' + steps.length, at: 10 + steps.length * 10, action: 'command', label: 'pnpm test ' + steps.length, status: 'done' })
    view.publish({ running: 1, sessions: [session('codex', [...steps])] })
  }
  expect(band()).toBeNull()
  arrive()
  const first = band()
  expect(first).not.toBeNull()
  expect(scopeTicks(timers)).toHaveLength(1)
  // 之后 28 秒里每 2 秒来一条：扫光还是同一个节点（不重播），示波线不再起定时器。
  for (let i = 0; i < 14; i++) {
    act(() => { vi.advanceTimersByTime(2000) })
    arrive()
    expect(row('codex:s' + (steps.length - 1)).closest('li')!.hasAttribute('data-enter')).toBe(true)
  }
  expect(band()).toBe(first)
  expect(scopeTicks(timers)).toHaveLength(1)
  // 过了 30 秒，下一条记录再动一次。
  act(() => { vi.advanceTimersByTime(2100) })
  arrive()
  expect(band()).not.toBe(first)
  expect(scopeTicks(timers)).toHaveLength(2)
})

it('adds a new event without print-in or a scope jump when reduced motion is requested', () => {
  vi.useFakeTimers({ now: 100 })
  const timers = vi.spyOn(window, 'setInterval')
  reducedMotion(true)
  const first: MonitorStep = { id: 'one', at: 10, action: 'read', label: 'a.ts', status: 'done' }
  const view = mount({ running: 0, sessions: [session('codex', [first])] })
  const path = document.querySelector('[data-monitor-region="events"] svg path')!
  const drawn = path.getAttribute('d')
  view.publish({ running: 1, sessions: [session('codex', [first, { id: 'two', at: 20, action: 'command', label: 'pnpm test', status: 'running' }])] })
  expect(row('codex:two')).not.toBeNull()
  expect(document.querySelectorAll('[data-monitor-region="events"] li[data-enter]')).toHaveLength(0)
  act(() => { vi.advanceTimersByTime(2000) })
  expect(document.querySelectorAll('[data-monitor-region="events"] li[data-enter]')).toHaveLength(0)
  expect(path.getAttribute('d')).toBe(drawn)
  expect(scopeTicks(timers)).toHaveLength(0)
})

it('hides secrets in the main row and in its expanded records', () => {
  vi.spyOn(Date, 'now').mockReturnValue(100)
  const secret = 'curl -H api_key=hunter2hunter2 --token sk-abcdefghijklmnop1234 https://example.test'
  mount({ running: 0, sessions: [{ ...session('codex', [
    { id: 'a', at: 10, action: 'command', label: secret, status: 'done' },
    { id: 'b', at: 20, action: 'command', label: secret, status: 'done' },
  ]), title: '部署 token=sessionsecret99' }] })
  const card = document.querySelector('[data-monitor-region="events"]') as HTMLElement
  fireEvent.click(within(card).getByRole('button', { name: '展开 2 条记录' }))
  expect(card.querySelectorAll('.' + css.eventRecords + ' button')).toHaveLength(2)
  fireEvent.click(within(card).getByRole('button', { name: '看原命令' }))
  for (const leaked of ['hunter2hunter2', 'sk-abcdefghijklmnop1234', 'sessionsecret99']) {
    expect(card.textContent, `事件区露出了应遮掉的「${leaked}」：会话名、主行明细和展开记录都要经过 safeToolText`).not.toContain(leaked)
  }
  expect(card.querySelector('pre')!.textContent).toContain('[redacted:credential]')
  expect(card.querySelector('pre')!.textContent).toContain('[redacted:token]')
})

it('swaps the list quietly when the source filter or the search changes', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const timers = vi.spyOn(window, 'setInterval')
  mount({ running: 0, sessions: [
    session('codex', [{ id: 'old', at: 10, action: 'read', label: 'a.ts', status: 'done' }]),
    session('claude', [{ id: 'newer', at: 20, action: 'read', label: 'b.ts', status: 'done' }]),
  ] })
  const entered = () => document.querySelectorAll('[data-monitor-region="events"] li[data-enter]')
  const source = (name: string) => within(screen.getByRole('group', { name: zh['monitor.filter'] })).getByRole('button', { name: new RegExp(`^${name}( |$)`, 'u') })
  const search = document.querySelector('input[type="search"]') as HTMLInputElement
  fireEvent.click(source(zh['monitor.codex']))
  expect(row('claude:newer')).toBeNull()
  // Back to every source: the newer Claude step reappears, but it did not just arrive.
  fireEvent.click(source(zh['monitor.all']))
  expect(row('claude:newer')).not.toBeNull()
  expect(entered()).toHaveLength(0)
  fireEvent.change(search, { target: { value: 'codex 会话' } })
  expect(row('claude:newer')).toBeNull()
  fireEvent.change(search, { target: { value: '' } })
  expect(row('claude:newer')).not.toBeNull()
  expect(entered()).toHaveLength(0)
  expect(scopeTicks(timers)).toHaveLength(0)
})

it('lets an earlier print-in finish when a second event arrives', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const steps: MonitorStep[] = [{ id: 'one', at: 10, action: 'read', label: 'a.ts', status: 'done' }]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  const entering = (id: string) => row(id).closest('li')!.hasAttribute('data-enter')
  steps.push({ id: 'two', at: 20, action: 'read', label: 'b.ts', status: 'done' })
  view.publish({ running: 0, sessions: [session('codex', [...steps])] })
  act(() => { vi.advanceTimersByTime(800) })
  steps.push({ id: 'three', at: 30, action: 'read', label: 'c.ts', status: 'done' })
  view.publish({ running: 0, sessions: [session('codex', [...steps])] })
  expect([entering('codex:two'), entering('codex:three')]).toEqual([true, true])
  act(() => { vi.advanceTimersByTime(600) })
  expect([entering('codex:two'), entering('codex:three')]).toEqual([false, true])
  act(() => { vi.advanceTimersByTime(800) })
  expect(entering('codex:three')).toBe(false)
})

it('refreshes a listed group in place when it gains a step', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const timers = vi.spyOn(window, 'setInterval')
  const repeat = (id: string, at: number): MonitorStep => ({ id, at, action: 'read', label: 'README.md', status: 'done' })
  const view = mount({ running: 0, sessions: [session('codex', [repeat('a', 10), repeat('b', 20)])] })
  const card = document.querySelector('[data-monitor-region="events"]') as HTMLElement
  fireEvent.click(within(card).getByRole('button', { name: '展开 2 条记录' }))
  const group = card.querySelector('li')!
  view.publish({ running: 0, sessions: [session('codex', [repeat('a', 10), repeat('b', 20), repeat('c', 30)])] })
  // Same row, new head: it must not replay the print-in, which would clip the open records.
  expect(card.querySelector('li')).toBe(group)
  expect(row('codex:c').closest('li')).toBe(group)
  expect(group.hasAttribute('data-enter'), '已有的折叠组收到新步骤只刷新内容，不重播打印进场').toBe(false)
  expect(within(card).getByRole('button', { name: '收起 3 条记录' }).textContent).toBe('×3')
  expect(card.querySelectorAll('.' + css.eventRecords + ' button')).toHaveLength(3)
  // The step did arrive, so the scope trace still jumps.
  expect(scopeTicks(timers)).toHaveLength(1)
})

it('drops a running print-in when the system switches to reduced motion', () => {
  vi.useFakeTimers({ now: 100 })
  const setReduced = reducedMotion(false)
  const first: MonitorStep = { id: 'one', at: 10, action: 'read', label: 'a.ts', status: 'done' }
  const view = mount({ running: 0, sessions: [session('codex', [first])] })
  view.publish({ running: 0, sessions: [session('codex', [first, { id: 'two', at: 20, action: 'write', label: 'b.ts', status: 'done' }])] })
  expect(row('codex:two').closest('li')!.hasAttribute('data-enter')).toBe(true)
  const path = document.querySelector('[data-monitor-region="events"] svg path')!
  setReduced(true)
  expect(document.querySelectorAll('[data-monitor-region="events"] li[data-enter], [data-monitor-region="events"] li[data-drop]')).toHaveLength(0)
  const drawn = path.getAttribute('d')
  act(() => { vi.advanceTimersByTime(1000) })
  expect(path.getAttribute('d')).toBe(drawn)
})

it('prints in the first live event of a ready but empty list, not the first load', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const first: MonitorStep = { id: 'one', at: 10, action: 'read', label: 'a.ts', status: 'done' }
  const entered = () => document.querySelectorAll('[data-monitor-region="events"] li[data-enter]')
  // Still loading: the list that the first scan delivers is not an arrival.
  const loading = mount({ ready: false, running: 0, sessions: [] })
  loading.publish({ ready: true, running: 0, sessions: [session('codex', [first])] })
  expect(row('codex:one')).not.toBeNull()
  expect(entered()).toHaveLength(0)
  loading.unmount()
  // Ready with nothing recorded: the first step is live.
  const ready = mount({ ready: true, running: 0, sessions: [session('codex', [])] })
  expect(document.querySelector('[data-monitor-region="events"] li')).toBeNull()
  ready.publish({ ready: true, running: 0, sessions: [session('codex', [first])] })
  expect(row('codex:one').closest('li')!.hasAttribute('data-enter'), '监控已就绪、列表为空时到来的第一条事件要播进场').toBe(true)
})

/**
 * jsdom 不排版：给事件行一个假高度（另加 1 像素下边线），行的位置按它前面各行的高度累加；并记下量过哪些行的高度。
 */
function rowHeights(height: (item: Element) => number) {
  const read: Element[] = []
  const isRow = (item: Element) => item.classList.contains(css.eventRow!)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: Element) {
    if (!isRow(this)) return 0
    read.push(this)
    return height(this)
  })
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    let top = 0
    for (let item = this.previousElementSibling; item; item = item.previousElementSibling) top += height(item) + 1
    return top
  })
  return read
}
const eventList = () => document.querySelector('[data-monitor-region="events"] ol') as HTMLElement
const eventItems = () => [...eventList().querySelectorAll<HTMLElement>('li.' + css.eventRow)]
const arrival = (id: string, at: number): MonitorStep => ({ id, at, action: 'read', label: id + '.ts', status: 'done' })
/** 每行进场状态：[在印出, 在让位, 让多少像素]。 */
const motionOf = (item: HTMLElement) => [item.hasAttribute('data-enter'), item.hasAttribute('data-drop'), item.style.getPropertyValue('--event-drop')]
/** 还带着进场属性或内联样式的行。 */
const inMotion = () => eventItems().filter(item => item.hasAttribute('data-enter') || item.hasAttribute('data-drop') || item.style.length > 0)

it('一条新记录只量一次新行的高度，后面的行各让位一次；到位后属性和内联样式全部摘掉，不再有任何改动', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const read = rowHeights(() => 61)
  const steps = [arrival('a', 10), arrival('b', 20)]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  expect(read, '没有新记录时不量高度').toHaveLength(0)
  const changes = new MutationObserver(() => {})
  changes.observe(eventList(), { subtree: true, attributes: true, attributeFilter: ['data-enter', 'data-drop', 'style'] })
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('c', 30)])] })
  const items = eventItems()
  expect(items.map(item => item.querySelector('[data-workbench-trace]')!.getAttribute('data-workbench-trace'))).toEqual(['codex:c', 'codex:b', 'codex:a'])
  // 让位的距离是这一行实际挪了多少（新行连下边线 62 像素）；时长写在列表上，速度和原先撑开时一样：0.28 秒走 220 像素。
  expect(eventList().style.getPropertyValue('--event-drop-ms')).toBe('78')
  expect(items.map(motionOf)).toEqual([[true, false, ''], [false, true, '62'], [false, true, '62']])
  expect(read, '只量新到的那一行，量一次；其余的行靠 transform 让位，不触发重排').toEqual([items[0]])
  // 每条新记录的样式改动有上限：新行一个属性，后面每行一个属性加一次内联样式，列表上写一次时长。
  expect(changes.takeRecords().length, '新记录进场时改动的属性太多：只许给新行挂 data-enter，给后面的行挂 data-drop 和让位量，给列表写一次时长').toBeLessThanOrEqual(1 + (items.length - 1) * 2 + 1)
  act(() => { vi.advanceTimersByTime(78) })
  expect(eventItems().map(motionOf)).toEqual([[true, false, ''], [false, false, ''], [false, false, '']])
  expect(changes.takeRecords().length).toBeLessThanOrEqual((items.length - 1) * 2 + 1)
  expect(eventList().style.length).toBe(0)
  act(() => { vi.advanceTimersByTime(1300) })
  expect(changes.takeRecords()).toHaveLength(1)
  expect(inMotion(), '动画播完不能留下属性或内联样式').toHaveLength(0)
  act(() => { vi.advanceTimersByTime(10_000) })
  expect(changes.takeRecords(), '记录到位后事件列表不能再有样式改动').toHaveLength(0)
  expect(read).toHaveLength(1)
  changes.disconnect()
})

it('同一批到的几条新记录合成一次进场：一起印出，后面的行只让位一次、让出这一批的总高度', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const read = rowHeights(item => item.querySelector('[data-workbench-trace="codex:c"]') ? 61 : 81)
  const timers = vi.spyOn(window, 'setTimeout')
  const steps = [arrival('a', 10), arrival('b', 20)]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  timers.mockClear()
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('c', 30), arrival('d', 40)])] })
  // 让出的是两行之和，时长按最高的一行算（原先几行是一起撑开的）；新行自己不让位。
  expect(eventList().style.getPropertyValue('--event-drop-ms')).toBe('103')
  expect(eventItems().map(motionOf)).toEqual([[true, false, ''], [true, false, ''], [false, true, '144'], [false, true, '144']])
  expect(read).toHaveLength(2)
  expect(timers.mock.calls.map(([, delay]) => delay).filter(delay => delay === 103 || delay === 1300).sort(), '一批新记录只起两个定时器：让位结束、印出结束').toEqual([103, 1300])
  act(() => { vi.advanceTimersByTime(103) })
  expect(eventList().querySelectorAll('[data-drop]')).toHaveLength(0)
  act(() => { vi.advanceTimersByTime(1197) })
  expect(eventList().querySelectorAll('[data-enter]'), '同一批的几行一起结束').toHaveLength(0)
})

it('前一条还在印出时又来一条：前一条接着印，并和其余的行一起给新行让位', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  rowHeights(() => 61)
  const steps = [arrival('a', 10)]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20)])] })
  act(() => { vi.advanceTimersByTime(400) })
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20), arrival('c', 30)])] })
  expect(eventItems().map(motionOf)).toEqual([[true, false, ''], [true, true, '62'], [false, true, '62']])
})

it('列表往下翻过时新记录不让位：浏览器会稳住正在看的内容，再滑一次反而会跳', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const read = rowHeights(() => 61)
  const steps = [arrival('a', 10)]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  Object.defineProperty(eventList(), 'scrollTop', { configurable: true, value: 40 })
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20)])] })
  expect(eventItems().map(motionOf)).toEqual([[true, false, ''], [false, false, '']])
  expect(read).toHaveLength(0)
})

it('窗口失焦或不可见时新记录不印出、不让位，正在播的立刻停掉', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  const read = rowHeights(() => 61)
  const foreground = (value: boolean) => act(() => {
    document.documentElement.dataset.foreground = String(value)
    window.dispatchEvent(new Event('monitor-foreground'))
  })
  try {
    foreground(true)
    const steps = [arrival('a', 10)]
    const view = mount({ running: 0, sessions: [session('codex', steps)] })
    view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20)])] })
    expect(eventList().querySelectorAll('[data-enter], [data-drop]')).toHaveLength(2)
    // 主进程在失焦和窗口不可见时都会把 data-foreground 置为 false（src/main/preload.ts）。
    foreground(false)
    expect(inMotion(), '退到后台时进场动画要立刻停掉').toHaveLength(0)
    read.length = 0
    view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20), arrival('c', 30)])] })
    expect(inMotion(), '后台到的新记录不播进场').toHaveLength(0)
    // 回到前台：后台期间到的记录直接在列表里，不补播。
    foreground(true)
    expect(row('codex:c')).not.toBeNull()
    expect(inMotion(), '回到前台不补播后台期间到的记录').toHaveLength(0)
    expect(read, '不播进场就不量高度').toHaveLength(0)
  } finally { delete document.documentElement.dataset.foreground }
})

it('上一轮让位还没走完又来一批（隔 30 毫秒）：旧行从当前看得见的位置接着滑，不跳位，动画重新起算', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  rowHeights(() => 61)
  const steps = [arrival('a', 10)]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20)])] })
  const [, first] = eventItems()
  expect([first!.getAttribute('data-drop'), first!.style.getPropertyValue('--event-drop')]).toEqual(['', '62'])
  act(() => { vi.advanceTimersByTime(30) })
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20), arrival('c', 30)])] })
  const [fresh, entering, old] = eventItems()
  expect(old).toBe(first)
  // 旧行上一轮 78 毫秒走 62 像素，过了 30 毫秒还剩 62 × 48/78 ≈ 38.2 没走完，加上这一批的 62。
  expect(old!.style.getPropertyValue('--event-drop'), '上一轮没走完的那一段要加进新的位移里，否则旧行会先跳到位再被推下去').toBe('100.2')
  expect(old!.getAttribute('data-drop'), '属性值要换一个，动画名才会换、动画才会带着新距离重来').toBe('again')
  // 上一批的新行这才第一次被推：只让这一批的高度。
  expect(motionOf(entering!)).toEqual([true, true, '62'])
  expect(motionOf(fresh!)).toEqual([true, false, ''])
  expect(eventList().style.getPropertyValue('--event-drop-ms')).toBe('78')
  // 上一轮的收尾定时器作废，按新一轮算：再过 77 毫秒还在，78 毫秒收干净。
  act(() => { vi.advanceTimersByTime(77) })
  expect(eventList().querySelectorAll('[data-drop]')).toHaveLength(2)
  act(() => { vi.advanceTimersByTime(1) })
  expect(eventList().querySelectorAll('[data-drop]')).toHaveLength(0)
  expect(eventList().style.length).toBe(0)
  // 走完以后再来一批，从头算，不带上一轮的剩余。
  act(() => { vi.advanceTimersByTime(2000) })
  view.publish({ running: 0, sessions: [session('codex', [...steps, arrival('b', 20), arrival('c', 30), arrival('d', 40)])] })
  expect(eventItems().slice(1).map(motionOf)).toEqual([[false, true, '62'], [false, true, '62'], [false, true, '62']])
})

it('同一轮里有一组又做了一步、挪到上面：让位按每一行实际挪了多少算，不是新行的高度', () => {
  vi.useFakeTimers({ now: 100 })
  reducedMotion(false)
  rowHeights(() => 61)
  const steps = [arrival('a', 10), arrival('b', 20), arrival('c', 30)]
  const view = mount({ running: 0, sessions: [session('codex', steps)] })
  view.publish({ running: 0, sessions: [session('codex', [...steps, { ...arrival('a', 40), id: 'a2' }, arrival('d', 50)])] })
  expect(eventItems().map(item => item.querySelector('[data-workbench-trace]')!.getAttribute('data-workbench-trace'))).toEqual(['codex:d', 'codex:a2', 'codex:c', 'codex:b'])
  // 上面多了新行，又插进来挪上去的那一组：c、b 实际各往下挪了两行；挪上去的那一组不滑。
  expect(eventItems().map(motionOf)).toEqual([[true, false, ''], [false, false, ''], [false, true, '124'], [false, true, '124']])
})

it('正在运行的清单在调度中心，事件里不重复列一遍', () => {
  vi.spyOn(Date, 'now').mockReturnValue(100)
  const busy: MonitorSession = { ...session('codex', [arrival('a', 10)]), status: 'running', activityAt: 90, lastRecordedAt: 90 }
  mount({ running: 1, sessions: [busy] })
  expect(document.querySelectorAll('[data-running-session]')).toHaveLength(1)
  expect(document.querySelector('[data-monitor-region="activity"] [data-running-session]')).not.toBeNull()
  expect(eventItems()).toHaveLength(1)
})

it('没有新快照时未来记录按时入栏，半小时后只去掉近期计数', () => {
  const now = 1_800_000_000_000
  vi.useFakeTimers({ now })
  const step: MonitorStep = { id: 'future', at: now + 1000, action: 'read', label: 'a.ts', status: 'done' }
  mount({ running: 0, sessions: [session('codex', [step])] })
  const hint = () => document.querySelector('[data-monitor-region="events"] .' + css.cardHint)
  expect(row('codex:future')).toBeNull()
  act(() => vi.advanceTimersByTime(1000))
  expect(row('codex:future')).not.toBeNull()
  expect(hint()).not.toBeNull()
  act(() => vi.advanceTimersByTime(RECENT_MS))
  expect(row('codex:future')).not.toBeNull()
  expect(hint()).toBeNull()
})
