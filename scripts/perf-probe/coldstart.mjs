// 冷启动测量：用独立的临时配置目录起一份已装应用（不碰正在运行的那份），
// 窗口设为全透明、不抢焦点、不接收点击，提醒全部关闭，不连真实 hub。
// 记录“打开到事件列表出现”的毫秒数和启动后 N 秒内各进程的 CPU 秒数，跑完即退出。
// 用法：node coldstart.mjs <次数> <每次秒数> <输出json> [应用路径]
import { spawn, execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

const RUNS = Number(process.argv[2] ?? 5)
const SECONDS = Number(process.argv[3] ?? 90)
const OUT = process.argv[4]
const APP = process.argv[5] ?? '/Applications/Agent 监控台.app'
const PORT = 9339
const sleep = ms => new Promise(r => setTimeout(r, ms))

function cpuTree(root) {
  const rows = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,time=,command='], { encoding: 'utf8' }).split('\n')
  const procs = rows.map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/)).filter(Boolean)
    .map(([, pid, ppid, time, cmd]) => ({ pid: +pid, ppid: +ppid, cmd, sec: time.split(':').reduce((a, x) => a * 60 + Number(x), 0) }))
  const ids = new Set([root]); let grew = true
  while (grew) { grew = false; for (const p of procs) if (!ids.has(p.pid) && ids.has(p.ppid)) { ids.add(p.pid); grew = true } }
  const out = { main: 0, renderer: 0, other: 0 }
  for (const p of procs.filter(p => ids.has(p.pid))) out[p.pid === root ? 'main' : /--type=renderer/.test(p.cmd) ? 'renderer' : 'other'] += p.sec
  out.total = out.main + out.renderer + out.other
  for (const k in out) out[k] = +out[k].toFixed(2)
  return out
}

async function connect(child) {
  const until = performance.now() + 30_000
  for (;;) {
    if (child.exitCode !== null || performance.now() > until) throw new Error('应用没起来或调试端口连不上')
    try {
      const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
      const ws = new WebSocket(list[0].webSocketDebuggerUrl)
      await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
      let id = 0; const wait = new Map(); const events = []
      ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && wait.has(m.id)) { wait.get(m.id)(m); wait.delete(m.id) } else events.push(m) }
      const send = (method, params = {}) => new Promise(r => { const i = ++id; wait.set(i, r); ws.send(JSON.stringify({ id: i, method, params })) })
      return { send, events, close: () => ws.close() }
    } catch { await sleep(20) }
  }
}

const HIDE = pid => `(() => {
  if (process.pid !== ${pid}) return 'other'
  const { app, BrowserWindow } = process.getBuiltinModule('module').createRequire('/x.js')('electron')
  app.focus = () => {}
  const quiet = w => { w.setOpacity(0.02); w.setIgnoreMouseEvents(true); w.setAlwaysOnTop(true, 'floating'); w.isFocused = () => true; const send = w.webContents.send.bind(w.webContents); w.webContents.send = (ch, ...a) => ch === 'monitor:foreground' ? send(ch, w.isVisible()) : send(ch, ...a); w.show = function () { return this.showInactive() }; w.focus = () => {}; w.moveTop = () => {} }
  app.on('browser-window-created', (_, w) => quiet(w))
  for (const w of BrowserWindow.getAllWindows()) quiet(w)
  return 'ok'
})()`
const COUNT = `(async () => { const { BrowserWindow } = process.getBuiltinModule('module').createRequire('/x.js')('electron')
  const w = BrowserWindow.getAllWindows()[0]; if (!w || w.webContents.isLoading()) return 0
  return await w.webContents.executeJavaScript('document.querySelectorAll("[data-monitor-region=events] li[data-agent]").length') })()`

async function portFree() {
  for (let i = 0; i < 100; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/json/list`) } catch { return }
    await sleep(100)
  }
  throw new Error(`端口 ${PORT} 一直被占用`)
}

async function once() {
  await portFree()
  const dir = mkdtempSync('/tmp/monitor-cold-')
  writeFileSync(join(dir, 'monitor-settings.json'), JSON.stringify(['error', 'approval']))
  const env = { ...process.env, AGENT_MONITOR_AUTOLOOP_CONFIG: join(dir, 'no-autoloop.json') }
  const t0 = performance.now()
  const child = spawn(join(APP, 'Contents/MacOS/Electron'), [`--user-data-dir=${dir}`, `--inspect=127.0.0.1:${PORT}`], { env, stdio: 'ignore' })
  children.add(child); child.once('exit', () => children.delete(child))
  let c
  try {
  c = await connect(child)
  // 窗口在应用就绪后才建，连上调试端口后立即装好隐藏窗口的钩子。
  let hooked
  for (let i = 0; i < 100 && hooked !== 'ok'; i++) {
    hooked = (await c.send('Runtime.evaluate', { expression: HIDE(child.pid), includeCommandLineAPI: true })).result?.result?.value
    if (hooked !== 'ok') await sleep(20)
  }
  if (hooked !== 'ok') { child.kill('SIGKILL'); throw new Error(hooked === 'other' ? '调试端口被别的进程占着' : '隐藏窗口的钩子没装上') }
  const pause = 0
  let listMs = null
  const deadline = performance.now() + SECONDS * 1000
  while (performance.now() < deadline && listMs === null) {
    const r = await c.send('Runtime.evaluate', { expression: COUNT, includeCommandLineAPI: true, awaitPromise: true, returnByValue: true })
    if ((r.result?.result?.value ?? 0) > 0) listMs = Math.round(performance.now() - t0 - pause)
    else await sleep(50)
  }
  await sleep(Math.max(0, deadline - performance.now()))
  const alive = child.exitCode === null
  const cpu = cpuTree(child.pid)
  return { listMs, alive, pauseMs: Math.round(pause), cpu }
  } finally {
    c?.close()
    child.kill('SIGTERM')
    await new Promise(r => { if (child.exitCode !== null) return r(); child.once('exit', r); setTimeout(() => { child.kill('SIGKILL'); r() }, 8000) })
    await sleep(1500)
    rmSync(dir, { recursive: true, force: true })
  }
}

const runs = []
const children = new Set()
const origSpawn = spawn
process.on('exit', () => { for (const c of children) try { c.kill('SIGKILL') } catch {} })
for (let i = 0, tries = 0; i < RUNS && tries < RUNS * 2; tries++) {
  try { const r = await once(); runs.push(r); i++; console.log(JSON.stringify(r)) }
  catch (error) { console.error('本次作废：' + error.message) }
}
const median = xs => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)] }
const ok = runs.filter(r => r.alive)
const summary = { app: APP, seconds: SECONDS, runs, median: {
  listMs: median(runs.map(r => r.listMs ?? Infinity)),
  main: median(ok.map(r => r.cpu.main)), renderer: median(ok.map(r => r.cpu.renderer)), total: median(ok.map(r => r.cpu.total)) } }
console.log(JSON.stringify(summary.median))
if (OUT) writeFileSync(OUT, JSON.stringify(summary, null, 1))
process.exit(0)
