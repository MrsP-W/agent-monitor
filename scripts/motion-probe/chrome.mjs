// 起一个无界面浏览器打开实测页，给出操作、截图和量帧的入口。只读本机打包好的页面，不联网。
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const cache = join(homedir(), 'Library/Caches/ms-playwright')
const browser = () => {
  for (const dir of readdirSync(cache).filter(name => /^chromium-\d+$/u.test(name)).sort().reverse()) {
    const app = join(cache, dir, 'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing')
    if (existsSync(app)) return app
  }
  throw new Error('没有找到 Playwright 自带的 Chromium，先装一份再量')
}
const page = pathToFileURL(resolve(import.meta.dirname, '../../build/motion-probe/index.html')).href

/** 开着的浏览器各自怎么收：结束整组进程，删掉临时用户目录。 */
const opened = new Set()
// 正常退出、报错都会走到 exit；收到信号时先转成退出。漏了这一步，脚本中途停下时浏览器就一直占着内存。
process.on('exit', () => { for (const stop of opened) stop() })
for (const [signal, code] of [['SIGHUP', 129], ['SIGINT', 130], ['SIGTERM', 143]]) process.on(signal, () => process.exit(code))

export async function open(options = {}) {
  // 忘了关、或者页面卡住不回话，最多留五分钟。
  setTimeout(() => { console.error('浏览器开了五分钟还没关，停下'); process.exit(1) }, 300_000).unref()
  const home = mkdtempSync(join(tmpdir(), 'motion-probe-'))
  let child
  const stop = () => {
    opened.delete(stop)
    try { if (child?.pid) process.kill(-child.pid, 'SIGKILL') } catch { /* 已经退出了。 */ }
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
  opened.add(stop)
  try { return await connect(home, one => { child = one }, stop, options) } catch (error) { stop(); throw error }
}

async function connect(home, started, stop, { width = 1440, height = 900, dark = false, reduced = false, long = false, url = page }) {
  const child = spawn(browser(), ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + home, '--allow-file-access-from-files', '--no-first-run', '--hide-scrollbars', '--host-resolver-rules=MAP * ~NOTFOUND', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'], detached: true })
  started(child)
  const port = await new Promise((ok, fail) => {
    let text = ''
    child.stderr.on('data', data => { text += data; const found = /ws:\/\/127\.0\.0\.1:(\d+)/u.exec(text); if (found) ok(found[1]) })
    child.on('error', fail)
    child.on('exit', () => fail(new Error('浏览器没起来：' + text.slice(-400))))
  })
  const target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(item => item.type === 'page')
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((ok, fail) => { socket.onopen = ok; socket.onerror = fail })
  socket.onclose = () => { for (const one of waiting.values()) one.fail(new Error('浏览器断开了')); waiting.clear() }
  let id = 0
  const waiting = new Map(), errors = [], events = new Map()
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data)
    if (message.id) { const one = waiting.get(message.id); waiting.delete(message.id); message.error ? one.fail(new Error(message.error.message)) : one.ok(message.result) }
    else {
      if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text)
      events.get(message.method)?.(message.params)
    }
  }
  const send = (method, params = {}) => new Promise((ok, fail) => { waiting.set(++id, { ok, fail }); socket.send(JSON.stringify({ id, method, params })) })
  const run = async expression => {
    const result = await send('Runtime.evaluate', { expression: `(async () => { ${expression} })()`, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const size = (w, h) => send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 2, mobile: false })
  await send('Page.enable'); await send('Runtime.enable'); await size(width, height)
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reduced ? 'reduce' : 'no-preference' }] })
  if (dark) await send('Page.addScriptToEvaluateOnNewDocument', { source: `localStorage.setItem('dsh-monitor-theme', 'night')` })
  const loaded = new Promise(done => events.set('Page.loadEventFired', done))
  await send('Page.navigate', { url: url + (long ? '?long' : '') })
  await loaded; await wait(900)
  return {
    send, run, wait, size, errors, on: (name, listener) => events.set(name, listener),
    shot: async (file, clip) => writeFileSync(file, Buffer.from((await send('Page.captureScreenshot', { format: 'png', ...(clip && { clip: { ...clip, scale: 1 } }) })).data, 'base64')),
    close: async () => { socket.close(); stop() },
  }
}
