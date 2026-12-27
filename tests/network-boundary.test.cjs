const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const networkModule = /^(?:(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:\/promises)?)|undici(?:\/.*)?|ws)$/
const globals = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'WebTransport', 'RTCPeerConnection'])

const research = 'src/main/committee-research.ts'
function socketImport(node) {
  if (!ts.isImportDeclaration(node) || node.moduleSpecifier.text !== 'node:net') return false
  const clause = node.importClause, names = clause?.namedBindings
  if (!names || clause.name || !ts.isNamedImports(names) || names.elements.length !== 1) return false
  const [name] = names.elements
  return !name.propertyName && name.name.text === 'createConnection'
}
function socketCall(node) {
  const call = node.parent
  if (!ts.isCallExpression(call) || call.expression !== node || call.arguments.length !== 1) return false
  const [options] = call.arguments
  if (!ts.isObjectLiteralExpression(options) || options.properties.length !== 1) return false
  const [field] = options.properties
  return ts.isPropertyAssignment(field) && ts.isIdentifier(field.name) && field.name.text === 'path' &&
    ts.isPropertyAccessExpression(field.initializer) && field.initializer.expression.kind === ts.SyntaxKind.ThisKeyword && field.initializer.name.text === 'path'
}

function violations(file, code) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const errors = []
  function visit(node) {
    let forbidden
    if (ts.isStringLiteralLike(node)) {
      const parent = node.parent
      const moduleName = parent.moduleSpecifier === node || ts.isExternalModuleReference(parent) ||
        (ts.isCallExpression(parent) && parent.arguments[0] === node && (parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
          /^(?:require|module\.require|process\.getBuiltinModule)$/.test(parent.expression.getText(source))))
      if (moduleName && networkModule.test(node.text) && !(file === 'src/main/autoloop.ts' && node.text === 'node:http') &&
        !(file === research && socketImport(parent))) forbidden = node.text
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
    }
    if (file === research && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))) {
      if (node.text === 'connect') forbidden = node.text
      if (node.text === 'createConnection' && !(ts.isImportSpecifier(node.parent) && socketImport(node.parent.parent.parent.parent)) &&
        !socketCall(node)) forbidden = node.text
    }
    if (forbidden) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      errors.push(`${file}:${line + 1} 使用了 ${forbidden}。本机请求卡走 autoloop.ts，OpenAI 解读走 explain.ts 的 net.fetch，立项调研只用 committee-research.ts 的本机套接字，界面通过预加载桥调用。`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return errors
}

test('主进程只在 autoloop.ts 使用 node:http、在 explain.ts 使用 Electron net.fetch，界面和共享模块只走桥接接口', () => {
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

/** 接进应用以后要关掉系统自带的网络错误上报：不关的话，网站在答复里写两个响应头，就能让监控台去访问它指定的别处，拦请求那里还看不到。 */
function reportProblems(all) {
  const main = 'src/main/main.ts', problems = []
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
  if (off !== 1) problems.push("src/main/main.ts 最外层要有、也只能有一句 app.commandLine.appendSwitch('disable-features', 'Reporting,NetworkErrorLogging')：不写，网站的答复能让监控台去访问别的地址。")
  return problems
}

test('主进程关闭网络错误上报', () => {
  const off = "app.commandLine.appendSwitch('disable-features', 'Reporting,NetworkErrorLogging')\n"
  const main = (code, more) => reportProblems({ 'src/main/main.ts': code, ...more })
  assert.deepEqual(main(off), [])
  assert.deepEqual(main(off.replace("Logging'", "Logging,Other'")), [])
  for (const code of ['', off.replace('Reporting,', ''), off.replace(',NetworkErrorLogging', ''), off + off, `// ${off}`, `void app.whenReady().then(() => { ${off} })`, `if (packaged) ${off}`,
    off + "app.commandLine.appendSwitch('disable-features', 'Other')", off + "app.commandLine.appendSwitch('enable-features', 'Reporting')", off + "app.commandLine.appendArgument('--disable-features=Other')"]) assert.ok(main(code).length, code)
  assert.ok(main(off, { 'src/main/preview.ts': "app.commandLine.appendSwitch('disable-features', 'Other')" }).length)
  const files = fs.readdirSync(path.join(root, 'src/main')).filter(name => name.endsWith('.ts'))
  assert.deepEqual(reportProblems(Object.fromEntries(files.map(name => ['src/main/' + name, fs.readFileSync(path.join(root, 'src/main', name), 'utf8')]))), [])
})

test('立项调研只准直连本机套接字，不能传主机名、端口或转交连接函数', () => {
  const file = 'src/main/committee-research.ts', load = "import { createConnection } from 'node:net'; "
  const call = 'createConnection({ path: this.path })'
  assert.deepEqual(violations(file, load + call), [])
  assert.ok(violations('src/main/main.ts', load + call).length)
  for (const code of [
    'createConnection(443)', "createConnection(80, 'localhost')", 'createConnection(options)', 'createConnection({ path: this.path, port })',
    'createConnection({ host, path: this.path })', 'createConnection({ ...options, path: this.path })', 'createConnection({ path: this.path }, 80)',
    'const dial = createConnection', 'createConnection.call(null, 443)', call + '.connect(80)', call + "['connect'](80)",
    "import { createConnection as dial } from 'node:net'", "import { createConnection, Socket } from 'node:net'", "import net from 'node:net'",
    "require('node:net')", "import('net')", "import { connect } from 'node:net'", "fetch(url)",
  ]) assert.ok(violations(file, load + code).length, code)
})
