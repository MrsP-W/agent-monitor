import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { beforeEach, expect, it, vi } from 'vitest'

// 只留弱引用：程序自己没拿着的通知会像在真应用里一样被回收。
const shown = vi.hoisted(() => [] as { title: string; ref: WeakRef<{ emit(event: string): void }> }[])
vi.mock('electron', () => ({
  nativeImage: { createFromPath: () => ({ resize: () => ({ setTemplateImage() {} }) }) },
  Menu: { buildFromTemplate: (items: unknown) => items },
  Tray: class { on() {} setTitle() {} setToolTip() {} setContextMenu() {} getBounds() { return { x: 0, y: 0, width: 18, height: 18 } } },
  screen: { getAllDisplays: () => [] },
  Notification: class {
    static isSupported() { return true }
    private readonly listeners: Record<string, () => void> = {}
    constructor(private readonly options: { title: string }) {}
    on(event: string, listener: () => void) { this.listeners[event] = listener }
    emit(event: string) { this.listeners[event]?.() }
    show() { shown.push({ title: this.options.title, ref: new WeakRef(this) }) }
  },
}))
import { MonitorTray } from '../../src/main/monitor-tray.ts'

beforeEach(() => { shown.length = 0 })
setFlagsFromString('--expose-gc')
const collect = async () => {
  await new Promise(done => setTimeout(done))
  ;(runInNewContext('gc') as () => void)()
}

it('通知过一阵再点仍然有反应，点过或关掉后不再留着', async () => {
  const focusCard = vi.fn(), open = vi.fn()
  const tray = new MonitorTray('/synthetic.png', open, vi.fn(), vi.fn(), focusCard)
  const issue = { project: '', sessionId: 'codex:/tmp/demo', stepId: 'fail', source: 'codex', kind: 'error', at: Date.now() } as const
  const healthy = { codex: 'ok', antigravity: 'ok', claude: 'ok' } as const
  tray.announce([{ id: 7, title: '要不要发布' }])
  tray.notifyCodexBar('missing', Date.now())
  await tray.update([], healthy, [issue.sessionId])
  await tray.update([issue], healthy, [issue.sessionId])
  expect(shown.map(item => item.title)).toEqual(['等你决定', '没装 CodexBar', 'Codex'])
  await collect()
  expect(shown.map(item => item.ref.deref() !== undefined)).toEqual([true, true, true])
  shown[0]!.ref.deref()!.emit('click')
  expect(focusCard).toHaveBeenCalledWith(7)
  shown[1]!.ref.deref()!.emit('close')
  await collect()
  expect(shown.map(item => item.ref.deref() !== undefined)).toEqual([false, false, true])
})

it('发系统通知只走一个入口，不会漏掉保留', () => {
  const root = join(import.meta.dirname, '../../src')
  const direct = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(name => /\.tsx?$/u.test(name) && readFileSync(join(root, name), 'utf8').includes('new Notification('))
  expect(direct, '改用 src/main/notice.ts 的 showNotice：没人拿着的通知会被回收，点了就没反应').toEqual(['main/notice.ts'])
})
