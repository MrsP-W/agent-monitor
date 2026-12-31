// 量浮标费不费处理器：node_modules/.bin/electron scripts/motion-probe/float-cost.cjs [打好包的 float.html]
// 不写路径就用当前源码。几种真会发生的场景各开一个几乎透明、点不到的小窗口，十秒左右出结果，不碰正在用的监控台。
// 呼吸应该交给显卡：页面每秒重算样式超过 5 次，就是退回给页面自己算了，占用会高出十倍，以退出码 1 结束。
const { execFileSync } = require('node:child_process')
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs')
const { cpus, tmpdir } = require('node:os')
const { join, resolve } = require('node:path')
const { app, BrowserWindow, screen } = require('electron')

const root = resolve(__dirname, '../..'), temp = mkdtempSync(join(tmpdir(), 'float-cost-')), given = process.argv[2]
app.setPath('userData', join(temp, 'data'))
app.dock?.hide()

function page() {
  if (given) return readFileSync(resolve(given), 'utf8')
  const script = execFileSync(join(root, 'node_modules/.bin/esbuild'), [join(root, 'src/float/float.ts'), '--bundle', '--format=iife', '--log-level=error'], { encoding: 'utf8' })
  const icon = name => 'data:image/png;base64,' + readFileSync(join(root, 'resources/float', name + '.png'), 'base64')
  return readFileSync(join(root, 'src/float/float.html'), 'utf8').replace(/__(CODEX|CLAUDE|ANTIGRAVITY)__/gu, (_, name) => icon(name.toLowerCase()))
    .replace('</body>', () => `<script>${script}</script></body>`)
}
const view = (codex, antigravity, claude, more) => ({ work: { codex, antigravity }, claude, waiting: 0, letters: [], room: { left: true, right: true }, ...more })
/** 每种场景：第几毫秒送什么过去。 */
const scenes = {
  三家一起开始忙: [[300, view([1], [2], true)]],
  'Claude 忙着派出一件': [[100, view([], [], true)], [500, view([1], [], true, { letters: [{ id: 1, to: 'codex', back: false }] })]],
  'Claude 忙着收到回信': [[100, view([1], [], true)], [500, view([], [], true, { letters: [{ id: 1, to: 'codex', back: true }] })]],
  又派一件数字变了: [[100, view([1], [], false)], [700, view([1, 2], [], false)]],
  刚交回马上又来: [[100, view([1], [], false)], [900, view([], [], false)], [1000, view([2], [], false)]],
  锁屏再解锁: [[100, view([1], [2], true)], [600, view([1], [2], true, { stop: true })], [1000, view([1], [2], true)]],
}
const nap = ms => new Promise(done => setTimeout(done, ms))

app.whenReady().then(async () => {
  const html = page(), { bounds, displayFrequency } = screen.getAllDisplays().sort((a, b) => b.displayFrequency - a.displayFrequency)[0]
  const opened = await Promise.all(Object.entries(scenes).map(async ([name, steps], index) => {
    const file = join(temp, index + '.html')
    const bridge = `window.floatBar = { onView: f => { for (const [at, view] of ${JSON.stringify(steps)}) setTimeout(() => f(view), at) }, over() {}, drag() {}, press() {}, menu() {} }`
    writeFileSync(file, html.replace('<body>', () => `<body><script>${bridge}</script>`))
    const window = new BrowserWindow({ width: 204, height: 292, x: bounds.x + 20 + index * 210, y: bounds.y + 60, type: 'panel', frame: false, transparent: true, backgroundColor: '#00000000',
      hasShadow: false, focusable: false, skipTaskbar: true, alwaysOnTop: true, show: false, webPreferences: { sandbox: true, partition: 'scene-' + index } })
    window.setIgnoreMouseEvents(true)
    window.setOpacity(.03)
    window.showInactive()
    await window.loadFile(file)
    window.webContents.debugger.attach()
    await window.webContents.debugger.sendCommand('Performance.enable')
    const count = async () => (await window.webContents.debugger.sendCommand('Performance.getMetrics')).metrics.find(one => one.name === 'RecalcStyleCount').value
    const breathing = () => window.webContents.executeJavaScript("document.getAnimations().filter(one => one.animationName === 'breathe' && one.playState === 'running').length")
    return { name, count, breathing, pid: window.webContents.getOSProcessId() }
  }))
  await nap(3500)
  app.getAppMetrics()
  // 一秒一段，取中间那段：换场景时重算零点几秒不算，一直退不回去的才算。
  const slices = []
  for (let index = 0, last = await Promise.all(opened.map(one => one.count())); index < 5; index++) {
    await nap(1000)
    const now = await Promise.all(opened.map(one => one.count()))
    slices.push(now.map((value, scene) => value - last[scene]))
    last = now
  }
  const awake = await Promise.all(opened.map(one => one.breathing()))
  const usage = app.getAppMetrics(), middle = scene => slices.map(one => one[scene]).sort((a, b) => a - b)[2]
  // 换算成占一个处理器核心的多少。
  const load = one => ((one ? one.cpu.percentCPUUsage : 0) * cpus().length).toFixed(0) + '%'
  const rows = opened.map(({ name, pid }, index) => ({ 场景: name, 每秒重算: middle(index), 界面占用: load(usage.find(one => one.pid === pid)) }))
  console.table(rows)
  console.log(`屏幕每秒刷新 ${Math.round(displayFrequency)} 次；${rows.length} 个窗口合起来画面处理占 ${load(usage.find(one => one.type === 'GPU'))}`)
  const still = opened.filter((_, index) => !awake[index])
  if (still.length) console.error('没在呼吸，量了不算：' + still.map(one => one.name).join('、') + '。系统开着「减少动态效果」时先关掉再量。')
  const bad = rows.filter(row => row.每秒重算 > 5)
  if (bad.length) console.error('呼吸退回给页面自己算了：' + bad.map(row => row.场景).join('、') + '。看看是不是有别的动画和呼吸放在同一层。')
  process.exitCode = bad.length || still.length ? 1 : 0
}).catch(error => { console.error(error); process.exitCode = 1 }).finally(() => { rmSync(temp, { recursive: true, force: true, maxRetries: 5 }); app.exit(process.exitCode) })
