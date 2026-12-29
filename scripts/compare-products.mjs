// Inspect release files as data. Never import a module or load a URL from either app.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join, normalize } from 'node:path'
import { createRequire } from 'node:module'
import ts from 'typescript'
import { transformSync } from 'esbuild'

// Use the HTML parser of the locked DOM test environment and Vite's own CSS parser.
const require = createRequire(import.meta.url)
const { parse, serialize } = createRequire(require.resolve('jsdom/package.json'))('parse5')
const postcss = createRequire(require.resolve('vite/package.json'))('postcss')
const sha256 = data => createHash('sha256').update(data).digest('hex')
const short = value => value.length <= 180 ? value : value.slice(0, 140) + '… [' + sha256(value).slice(0, 12) + ']'

function canonicalJS(source, format) {
  // Reprint without comments or source paths. Minify only bound identifiers. Preserve
  // statement order, properties, directives, string values, and executable expressions.
  return transformSync(source, { format, minifyIdentifiers: true, legalComments: 'none', charset: 'utf8' }).code
}

function renderer(html) {
  const document = parse(html)
  const selectors = new Set(), keyframes = new Set(), fonts = new Set()
  const urls = [], chinese = new Set(), attributes = new Set(), jsAttributes = new Set()
  const sheets = [], programs = []
  function text(value, fromJS = false) {
    if (/\p{Script=Han}/u.test(value)) chinese.add(value)
    for (const [name] of value.matchAll(/\b(?:data|aria)-[a-z][\w-]*/g)) {
      attributes.add(name)
      if (fromJS) jsAttributes.add(name)
    }
  }
  function dataURL(url) {
    const comma = url.indexOf(',')
    if (comma < 0) throw new Error('无效的 data URL')
    const header = url.slice(5, comma)
    const payload = url.slice(comma + 1)
    const base64 = /;base64$/i.test(header)
    if (base64 && !/^(?:[a-z0-9+/]{4})*(?:[a-z0-9+/]{2}(?:==)?|[a-z0-9+/]{3}=?)?$/i.test(payload.replace(/\s/g, ''))) {
      throw new Error('无效的 base64 data URL')
    }
    const bytes = base64 ? Buffer.from(payload, 'base64')
      : Buffer.from(payload.replace(/%([a-f\d]{2})|[^%]+/gi, (part, hex) =>
        hex ? String.fromCharCode(parseInt(hex, 16)) : Buffer.from(part).toString('latin1')), 'latin1')
    const id = header.replace(/;base64$/i, '') + ' ' + bytes.length + ' B ' + sha256(bytes)
    urls.push(id)
    return id
  }
  function css(source) {
    const root = postcss.parse(source)
    root.walkDecls(decl => {
      // Keep the binding between a particular face/descriptor and its exact font bytes.
      decl.value = decl.value.replace(/url\(\s*(?:"(data:[^"]*)"|'(data:[^']*)'|(data:[^)\s]*))\s*\)/gi,
        (_, doubleQuoted, singleQuoted, unquoted) => 'url("' + dataURL(doubleQuoted ?? singleQuoted ?? unquoted) + '")')
      if (/\p{Script=Han}/u.test(decl.value)) text(decl.value)
    })
    root.walkRules(rule => {
      if (rule.parent.type === 'atrule' && /keyframes$/i.test(rule.parent.name)) return
      for (const selector of rule.selectors) {
        selectors.add(selector)
        text(selector)
      }
    })
    root.walkAtRules(rule => {
      if (/keyframes$/i.test(rule.name)) keyframes.add(rule.name + ' ' + rule.params)
      if (rule.name.toLowerCase() === 'font-face') fonts.add(rule.toString())
    })
    // Include order, nested contexts, declarations and keyframe bodies in addition to sets.
    sheets.push(root.toString())
  }
  function javascript(source) {
    const ast = ts.createSourceFile('renderer.js', source, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS)
    function visit(node) {
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        text(node.text, true)
        if (/^data:[\w.+/-]+(?:;[^,\s]*)?,/.test(node.text)) dataURL(node.text)
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
    programs.push(canonicalJS(source, 'esm'))
  }
  function visit(node) {
    for (const { name, value } of node.attrs ?? []) {
      text(name)
      text(value)
      if (value.startsWith('data:')) dataURL(value)
    }
    if (node.tagName === 'style' || node.tagName === 'script') {
      const source = node.childNodes.map(child => child.value).join('')
      if (node.tagName === 'style') css(source)
      else javascript(source)
      node.childNodes = []
    } else {
      if (node.nodeName === '#text') text(node.value)
      for (const child of node.childNodes ?? []) visit(child)
      if (node.content) visit(node.content)
    }
  }
  visit(document)
  if (!sheets.length || !programs.length) throw new Error('renderer.html 缺少内嵌样式或脚本')
  return { selectors, keyframes, fonts, urls, chinese, attributes, jsAttributes, sheets, programs, shell: serialize(document) }
}

function compare(candidate, reference) {
  let failures = 0
  function same(label, actual, expected) {
    if (actual === expected) {
      console.log('✓ ' + label)
      return
    }
    failures++
    let i = 0
    while (i < actual.length && i < expected.length && actual[i] === expected[i]) i++
    console.error('✗ ' + label + '，首处差异偏移 ' + i +
      '\n  参考 ' + short(expected.slice(Math.max(0, i - 35), i + 110)) +
      '\n  成品 ' + short(actual.slice(Math.max(0, i - 35), i + 110)))
  }
  function inventory(label, values, baseline) {
    // Preserve multiplicity for repeated assets. Sets already supply unique entries.
    const counts = new Map()
    for (const x of baseline) counts.set(x, (counts.get(x) ?? 0) + 1)
    for (const x of values) counts.set(x, (counts.get(x) ?? 0) - 1)
    const differences = [...counts].filter(([, count]) => count)
    if (differences.length) {
      failures++
      console.error('✗ ' + label + '，差异 ' + differences.length)
      for (const [value, count] of differences) console.error('  ' + (count > 0 ? '缺少 ' : '多出 ') + Math.abs(count) + ' × ' + short(value))
    } else console.log('✓ ' + label + ' ' + (values.size ?? values.length))
  }
  function resources(app) {
    const path = normalize(app).replace(/\/$/, '')
    return path.endsWith('/Contents/Resources/app') ? path : join(path, 'Contents', 'Resources', 'app')
  }
  const read = (app, name) => readFileSync(join(resources(app), name))
  const [a, b] = [candidate, reference].map(app => renderer(read(app, 'renderer.html').toString('utf8')))
  for (const [key, label] of Object.entries({ selectors: 'CSS 选择器', keyframes: '@keyframes', fonts: '@font-face',
    urls: 'data URL（MIME、字节数、SHA-256）', chinese: '中文字符串', attributes: 'data-/aria- 属性',
    jsAttributes: 'JS 中的 data-/aria- 属性' })) inventory(label, a[key], b[key])
  same('HTML 文档结构', a.shell, b.shell)
  same('CSS 声明、层叠顺序和动画内容', JSON.stringify(a.sheets), JSON.stringify(b.sheets))
  same('渲染脚本', JSON.stringify(a.programs), JSON.stringify(b.programs))
  for (const name of ['main.cjs', 'preload.cjs', 'monitor-usage-worker.cjs', 'model-resolver.cjs', 'float-preload.cjs']) {
    if (name === 'float-preload.cjs' && ![candidate, reference].some(app => existsSync(join(resources(app), name)))) continue
    const code = app => canonicalJS(read(app, name).toString('utf8'), 'cjs')
    same(name, code(candidate), code(reference))
  }
  const assets = ['package.json', 'model-schemas.json', 'tray-icon.png']
  for (const native of ['codex-session-tree.node', '../../MacOS/group-speech', 'float.html', 'float-glass.node']) {
    if ([candidate, reference].some(app => existsSync(join(resources(app), native)))) assets.push(native)
  }
  for (const name of assets) {
    same(name, sha256(read(candidate, name)), sha256(read(reference, name)))
  }
  return failures === 0
}

if (process.argv.length !== 4) {
  console.error('用法：node scripts/compare-products.mjs "待检.app" "参考.app"')
  process.exitCode = 2
} else {
  try {
    if (!compare(...process.argv.slice(2))) process.exitCode = 1
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
