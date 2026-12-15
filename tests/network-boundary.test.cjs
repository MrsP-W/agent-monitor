const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const networkModule = /^(?:(?:node:)?(?:https?|http2|net|tls|dgram|dns(?:\/promises)?)|undici(?:\/.*)?|ws)$/
const globals = new Set(['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'WebTransport', 'RTCPeerConnection'])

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
    }
    if (forbidden) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source))
      errors.push(`${file}:${line + 1} 使用了 ${forbidden}。本机请求卡走 autoloop.ts，OpenAI 解读走 explain.ts 的 net.fetch，界面通过预加载桥调用。`)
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
