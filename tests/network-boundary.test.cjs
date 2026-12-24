const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const networkModule = /^(?:(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:\/promises)?)|undici(?:\/.*)?|ws)$/
const globals = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'WebTransport', 'RTCPeerConnection'])

const watch = 'src/main/site-watch.ts'
/** 巡检唯一许可的写法：选项直接写在里面，不跟跳转、不带登录信息、只读。 */
function onlyAsks(call) {
  const options = call.arguments[0]
  if (call.arguments.length !== 1 || !ts.isObjectLiteralExpression(options)) return false
  if (!options.properties.every(item => (ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item)) && ts.isIdentifier(item.name))) return false
  const given = Object.fromEntries(options.properties.map(item => [item.name.text, item.initializer && ts.isStringLiteralLike(item.initializer) ? item.initializer.text : undefined]))
  return Object.keys(given).sort().join() === 'credentials,method,redirect,url' && given.credentials === 'omit' && given.method === 'GET' && given.redirect === 'manual'
}

function violations(file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const errors = []
  let asks = 0
  function visit(node) {
    let forbidden
    if (ts.isStringLiteralLike(node)) {
      const parent = node.parent
      const moduleName = parent.moduleSpecifier === node || ts.isExternalModuleReference(parent) ||
        (ts.isCallExpression(parent) && parent.arguments[0] === node && (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
          /^(?:require|module\.require|process\.getBuiltinModule)$/.test(parent.expression.getText(source))))
      if (moduleName && networkModule.test(node.text) && !(file === 'src/main/autoloop.ts' && node.text === 'node:http')) forbidden = node.text
      if (ts.isElementAccessExpression(parent) && (globals.has(node.text) || node.text === 'net')) forbidden = node.text
    } else if (ts.isIdentifier(node)) {
      const parent = node.parent
      const netMember = node.text === 'net' && (ts.isImportSpecifier(parent) || ts.isBindingElement(parent) ||
        (ts.isPropertyAccessExpression(parent) && parent.name === node))
      if (globals.has(node.text) || netMember) forbidden = node.text
      if (file === 'src/main/explain.ts') {
        const netFetch = ts.isPropertyAccessExpression(parent) && parent.expression.getText(source) === 'net' &&
          parent.name.text === 'fetch' && ts.isCallExpression(parent.parent) && parent.parent.expression === parent
        if (node.text === 'net') {
          const electronNet = ts.isImportSpecifier(parent) && !parent.propertyName && parent.parent.parent.parent.moduleSpecifier.text === 'electron'
          forbidden = electronNet || netFetch ? undefined : 'net'
        } else if (node.text === 'fetch' && netFetch) forbidden = undefined
      }
      if (file === watch && node.text === 'net') {
        const imported = ts.isImportSpecifier(parent) && !parent.propertyName && parent.parent.parent.parent.moduleSpecifier.text === 'electron'
        const call = ts.isPropertyAccessExpression(parent) && parent.expression === node && ts.isCallExpression(parent.parent) && parent.parent.expression === parent ? parent.parent : undefined
        const fine = imported || (call && (parent.name.text === 'isOnline' || (parent.name.text === 'request' && onlyAsks(call) && ++asks === 1)))
        forbidden = fine ? undefined : 'net'
      }
    }
    // 跟着跳转、另加请求头，都会让「只问他填的那个网址、不带登录信息」落空。
    if (file === watch && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) {
      if (node.text === 'followRedirect') forbidden = node.text
      if (node.text === 'setHeader' && !/\.setHeader\('Cache-Control', 'no-cache'\)$/.test(node.parent.parent.getText(source))) forbidden = node.text
    }
    if (forbidden) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      errors.push(`${file}:${line + 1} 使用了 ${forbidden}。本机请求卡走 autoloop.ts，OpenAI 解读走 explain.ts 的 net.fetch，看网站打不打得开走 site-watch.ts 的那一处 net.request，界面通过预加载桥调用。`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return errors
}

test('主进程只在 autoloop.ts 使用 node:http、在 explain.ts 使用 Electron net.fetch、在 site-watch.ts 使用一处 net.request，界面和共享模块只走桥接接口', () => {
  const errors = []
  for (const name of fs.readdirSync(path.join(root, 'src'), { recursive: true })) {
    if (!/\.[cm]?[jt]sx?$/.test(name) || name.endsWith('.d.ts')) continue
    const file = 'src/' + name
    errors.push(...violations(file, fs.readFileSync(path.join(root, file), 'utf8')))
  }
  assert.deepEqual(errors, [])
})

test('联网守卫覆盖模块导入、浏览器和 Electron 网络接口', () => {
  const explain = 'src/main/explain.ts'
  assert.deepEqual(violations(explain, "import { net } from 'electron'; net.fetch(endpoint, options)"), [])
  for (const code of ["fetch(url)", "require('node:https')", "import('undici')", "window.fetch(url)", "net.request(url)", "const other = net"]) {
    assert.ok(violations(explain, code).length, code)
  }
  for (const file of ['src/main/main.ts', 'src/renderer/renderer.tsx']) {
    assert.deepEqual(violations(file, 'const net = gross - tax'), [])
    for (const code of ["process.getBuiltinModule('node:http')", "import { request } from 'node:http'", "require('https')", "import('net')",
      "import { net as network } from 'electron'", "window['fetch'](url)", 'new WebSocket(url)', 'navigator.sendBeacon(url)']) {
      assert.ok(violations(file, code).length, file + ': ' + code)
    }
  }
})

test('巡检的例外只给 site-watch.ts 的一种写法，换个写法照样拦', () => {
  const load = "import { net } from 'electron'; ", ask = "net.request({ url, method: 'GET', redirect: 'manual', credentials: 'omit' })"
  assert.deepEqual(violations(watch, `${load}if (net.isOnline()) { const request = ${ask}; request.setHeader('Cache-Control', 'no-cache'); request.end() }`), [])
  for (const file of ['src/main/main.ts', 'src/main/release.ts', 'src/main/explain.ts', 'src/shared/project.ts', 'src/renderer/renderer.tsx']) assert.ok(violations(file, load + ask).length, file)
  for (const code of [
    'net.request(url)', 'net.request(options)', "net['request']({ url })", 'net.fetch(url)', 'net.resolveHost(name)', 'const other = net', 'const { request } = net', 'const request = net.request', 'net.request.call(net, options)', 'new net.WebSocket(url)', 'export { net }', 'use(net)',
    ask.replace('manual', 'follow'), ask.replace('omit', 'include'), ask.replace('GET', 'POST'), ask.replace("'manual'", 'mode'), ask.replace(", credentials: 'omit'", ''), ask.replace(", redirect: 'manual'", ''),
    ask.replace('url,', '...more, url,'), ask.replace('url,', 'url, useSessionCookies: true,'), ask.replace('url,', 'url, session: other,'), ask.replace('url,', 'url, headers: { Cookie: cookie },'), ask.replace('redirect:', "'redirect':"), `${ask}; ${ask}`,
    `${ask}.followRedirect()`, `${ask}['followRedirect']()`, `${ask}.setHeader('Cookie', cookie)`, `${ask}.setHeader(name, value)`, `${ask}['setHeader']('Cookie', cookie)`,
    "import { net as other } from 'electron'", "require('electron').net.request(url)", "import http from 'node:http'", "import('node:https')", 'fetch(url)', 'new WebSocket(url)',
  ]) assert.ok(violations(watch, load + code).length, code)
})

/** 接进应用以后要关掉系统自带的网络错误上报：不关的话，网站在答复里写两个响应头，就能让监控台去访问它指定的别处，拦请求那里还看不到。 */
function reportProblems(all) {
  const main = 'src/main/main.ts', problems = []
  if (!/from '\.\/site-watch\.ts'/.test(all[main])) return problems
  let off = 0
  for (const [file, code] of Object.entries(all)) {
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
    const visit = node => {
      if (ts.isStringLiteralLike(node) && /^(?:--)?(?:disable|enable)-features/.test(node.text)) {
        const call = node.parent, value = ts.isCallExpression(call) && call.arguments[1]
        const names = value && ts.isStringLiteralLike(value) ? value.text.split(',') : []
        // 写在最外层，保证赶在启动之前；同一个开关写两次，后一次会盖掉前一次。
        const fine = file === main && node.text === 'disable-features' && ts.isCallExpression(call) && call.expression.getText(source) === 'app.commandLine.appendSwitch' &&
          ts.isExpressionStatement(call.parent) && ts.isSourceFile(call.parent.parent) && names.includes('Reporting') && names.includes('NetworkErrorLogging')
        if (fine) off++
        else problems.push(`${file} 另写了一处 ${node.text}：会盖掉关网络错误上报的那一句，合到 main.ts 最外层那一句里。`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  if (off !== 1) problems.push("src/main/main.ts 最外层要有、也只能有一句 app.commandLine.appendSwitch('disable-features', 'Reporting,NetworkErrorLogging')：不写，被巡检的网站能让监控台去访问别的地址。")
  return problems
}

test('接上巡检的 main.ts 要关掉网络错误上报', () => {
  const load = "import { SiteWatch } from './site-watch.ts'\n", off = "app.commandLine.appendSwitch('disable-features', 'Reporting,NetworkErrorLogging')\n"
  const main = (code, more) => reportProblems({ 'src/main/main.ts': code, ...more })
  assert.deepEqual(main(''), [])
  assert.deepEqual(main(load + off), [])
  assert.deepEqual(main(load + off.replace("Logging'", "Logging,Other'")), [])
  for (const code of ['', off.replace('Reporting,', ''), off.replace(',NetworkErrorLogging', ''), off + off, `// ${off}`, `void app.whenReady().then(() => { ${off} })`, `if (packaged) ${off}`,
    off + "app.commandLine.appendSwitch('disable-features', 'Other')", off + "app.commandLine.appendSwitch('enable-features', 'Reporting')", off + "app.commandLine.appendArgument('--disable-features=Other')"]) assert.ok(main(load + code).length, code)
  assert.ok(main(load + off, { 'src/main/preview.ts': "app.commandLine.appendSwitch('disable-features', 'Other')" }).length)
  const files = fs.readdirSync(path.join(root, 'src/main')).filter(name => name.endsWith('.ts'))
  assert.deepEqual(reportProblems(Object.fromEntries(files.map(name => ['src/main/' + name, fs.readFileSync(path.join(root, 'src/main', name), 'utf8')]))), [])
})
