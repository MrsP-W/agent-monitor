/** 从项目根目录运行。只用本地 Electron，测试项目、用户目录、构建物都放在临时目录。 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { buildSync } from 'esbuild'

const electron = resolve(process.argv[2] ?? 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
mkdirSync('build', { recursive: true })
const home = realpathSync(mkdtempSync(resolve('build/preview-')))
const profile = join(home, 'profile')
const page = `<!doctype html><meta charset="utf-8"><button>写意见</button><script>
let clicked = 0
const button = document.querySelector('button')
button.onclick = () => clicked++
addEventListener('message', event => {
  if (event.source !== parent || event.data !== '点一下') return
  button.click()
  parent.postMessage({ clicked, bridge: typeof window.dshDesktop }, '*')
})
</script>`

async function verify() {
  const previews = window.dshDesktop.generationMonitor.dispatch.previews
  for (const key of ['静态', '服务']) {
    if (!await previews.start(key)) throw Error('启动失败 ' + key)
    let state
    do {
      await new Promise(done => setTimeout(done, 100))
      state = await previews.read(key)
    } while (state?.state === 'starting')
    if (state?.state !== 'running') throw Error(JSON.stringify(state))
    if (key === '服务' && new URL(state.url).hostname !== 'localhost') throw Error('没有保留 localhost')
    const frame = document.createElement('iframe')
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-modals')
    const result = Promise.withResolvers()
    let picked = false
    const heard = event => {
      if (event.source !== frame.contentWindow) return
      if (event.data.type === 'ready') {
        event.source.postMessage({ preview: 'ask', type: 'picking', on: true }, '*')
        event.source.postMessage('点一下', '*')
      }
      if (event.data.type === 'picked') picked = event.data.spot.what.includes('写意见')
      if ('clicked' in event.data) result.resolve(event.data)
    }
    window.addEventListener('message', heard)
    frame.src = state.url
    document.body.append(frame)
    const { clicked, bridge } = await result.promise
    window.removeEventListener('message', heard)
    if (!picked || clicked || bridge !== 'undefined') throw Error('点击拦截或隔离失败')
    const { x, y, width, height } = frame.getBoundingClientRect()
    const png = await previews.capture(key, { x, y, width, height })
    if (!png || png.length < 100 || png[0] !== 137) throw Error('截图失败')
    frame.remove()
    await previews.stop(key)
  }
  return '静态和服务均通过注入、点击拦截、桥接隔离和截图检查'
}

try {
  const groups = {}
  for (const name of ['静态', '服务']) {
    const dir = join(home, name)
    mkdirSync(dir)
    groups[name] = { dir, added: name }
    writeFileSync(join(dir, 'index.html'), page)
  }
  writeFileSync(join(home, '服务/package.json'), JSON.stringify({ scripts: { dev: 'node service.cjs' } }))
  writeFileSync(join(home, '服务/service.cjs'), `
    require('node:http').createServer((req,res) => {
      res.writeHead(200, { 'Content-Type': 'text/html', 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'; img-src 'self'" })
      res.end(require('node:fs').readFileSync('index.html'))
    }).listen(0, '127.0.0.1', function () { console.log('http://localhost:' + this.address().port + '/') })`)
  mkdirSync(join(profile, 'groups'), { recursive: true })
  writeFileSync(join(profile, 'groups/groups.json'), JSON.stringify(groups))
  writeFileSync(join(home, 'renderer.html'), '<!doctype html><body></body>')
  writeFileSync(join(home, 'package.json'), '{"name":"preview-smoke","main":"test.cjs"}')
  for (const name of ['main', 'preload', 'monitor-usage-worker']) buildSync({
    entryPoints: ['src/main/' + name + '.ts'], bundle: true, platform: 'node', format: 'cjs',
    external: ['electron'], outfile: join(home, name + '.cjs'),
  })
  writeFileSync(join(home, 'test.cjs'), `
    const { app } = require('electron')
    const fail = error => { console.error(error); process.exitCode = 1; app.quit() }
    const timeout = setTimeout(() => fail('验证超时'), 80000)
    app.once('browser-window-created', (_, win) => {
      win.setPosition(-5000, -5000)
      win.webContents.once('did-finish-load', async () => {
        try {
          console.log(await win.webContents.executeJavaScript(${JSON.stringify('(' + verify.toString() + ')()')}))
          require('node:fs').writeFileSync(require('node:path').join(__dirname, 'passed'), '通过')
          app.quit()
        } catch (error) { fail(error) }
        finally { clearTimeout(timeout) }
      })
    })
    require('./main.cjs')`)
  execFileSync(electron, ['--user-data-dir=' + profile, home], {
    env: { HOME: home, TMPDIR: home, PATH: dirname(process.execPath) + ':/usr/bin:/bin:/usr/sbin:/sbin',
      AGENT_MONITOR_AUTOLOOP_CONFIG: join(home, '不存在.json') }, stdio: 'inherit',
  })
  if (!existsSync(join(home, 'passed'))) throw Error('未通过看效果验证')
} finally { rmSync(home, { recursive: true, force: true }) }
