/**
 * 6.0 一直要守着的几条。对应的文件还没写的，文件一出现就开始查；每条查法都先拿写错的样子试过，确认拦得住。
 * 谁能联网由 network-boundary.test.cjs 守：没登记的文件一联网就过不了，这里只管巡检联网的写法。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import { expect, it } from 'vitest'

type Files = Record<string, string>
const main = 'src/main/'
const files: Files = Object.fromEntries(readdirSync(main).filter(name => name.endsWith('.ts')).map(name => [main + name, readFileSync(main + name, 'utf8')]))

function walk(file: string, code: string, visit: (node: ts.Node, source: ts.SourceFile) => void) {
  const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true)
  const step = (node: ts.Node) => { visit(node, source); ts.forEachChild(node, step) }
  step(source)
}
const nameOf = (node: { name?: ts.Node | undefined }) => node.name?.getText() ?? ''

/** 触发上线和退回只有 release.ts 的 run 一个入口，要带摘要，只有 project-ipc.ts 的一处能叫它。 */
function releaseProblems(all: Files) {
  const problems: string[] = [], release = main + 'release.ts', ipc = main + 'project-ipc.ts'
  if (all[release] === undefined) return problems
  let entries = 0, calls = 0, records = 0
  for (const [file, code] of Object.entries(all)) walk(file, code, node => {
    if (file === release && nameOf(node as ts.NamedDeclaration) === 'run' && (ts.isFunctionLike(node) || ts.isPropertyDeclaration(node) || ts.isVariableDeclaration(node))) {
      entries++
      const how = ts.isFunctionLike(node) ? node : (node as ts.VariableDeclaration).initializer
      const digest = how && ts.isFunctionLike(how) ? how.parameters.find(item => nameOf(item) === 'digest') : undefined
      if (!digest || digest.questionToken || digest.initializer || digest.type?.kind !== ts.SyntaxKind.StringKeyword) problems.push(`${file} 的 run 要有一个必填的 digest: string：他点头时看到的那份清单的摘要。`)
    }
    // 记下「同意了」就是一次新的上线或退回，只能有一处。
    if (ts.isPropertyAssignment(node) && nameOf(node) === 'state' && ts.isStringLiteralLike(node.initializer) && node.initializer.text === 'agreed') {
      if (file !== release || ++records > 1) problems.push(`${file} 又开了一处上线或退回：都从 release.ts 的 run 走，种类由摘要对应的那份清单定。`)
    }
    if (ts.isCallExpression(node)) {
      const text = node.expression.getText(), own = file === release && /^(?:this\.)?run$/u.test(text)
      if (own || /release\w*[?!]?\.run$/iu.test(text)) if (file !== ipc || ++calls > 1) problems.push(`${file} 不能触发上线或退回：只有 project-ipc.ts 处理他点的「同意」那一处能叫 run。`)
    }
  })
  if (entries !== 1) problems.push(`${release} 要有、也只能有一个 run。`)
  return problems
}

it('触发上线和退回只有一个入口，要带摘要', () => {
  const good = { 'src/main/release.ts': "class Releases { async run(group: string, digest: string, ticked: string[]) { this.save({ state: 'agreed' }) } }", 'src/main/project-ipc.ts': 'releases.run(key, digest, ticked)' }
  expect(releaseProblems(good)).toEqual([])
  const bad: Files[] = [
    { 'src/main/release.ts': 'class Releases { run(group: string) {} }' }, { 'src/main/release.ts': 'class Releases { run(group: string, digest?: string) {} }' },
    { 'src/main/release.ts': "export const run = (digest = '') => {}" }, { 'src/main/release.ts': 'class Releases {}' },
    { ...good, 'src/main/release.ts': good['src/main/release.ts'].replace(/\}$/u, "back() { this.save({ state: 'agreed' }) } }") },
    { ...good, 'src/main/release.ts': good['src/main/release.ts'].replace(/\}$/u, 'recover() { this.run(a, b, c) } }') },
    { ...good, 'src/main/groups.ts': 'this.options.releases.run(key, digest, [])' }, { ...good, 'src/main/project-ipc.ts': 'releases.run(a, b, c); releases?.run(a, b, c)' },
  ]
  for (const item of bad) expect(releaseProblems(item), JSON.stringify(item)).not.toEqual([])
  expect(releaseProblems(files)).toEqual([])
})

/** 巡检只看打不打得开：不跟着跳转，不带登录信息，只读。 */
function watchProblems(code: string) {
  const problems: string[] = []
  walk('site-watch.ts', code, node => {
    if (!ts.isIdentifier(node) || node.text !== 'net' || ts.isImportSpecifier(node.parent)) return
    const member = node.parent, call = member.parent
    if (ts.isPropertyAccessExpression(member) && member.expression === node && ts.isCallExpression(call) && call.expression === member) {
      if (member.name.text === 'isOnline') return
      const options = call.arguments[0]
      if (member.name.text === 'request' && options && ts.isObjectLiteralExpression(options) && options.properties.every(item => ts.isPropertyAssignment(item) || ts.isShorthandPropertyAssignment(item))) {
        const given = Object.fromEntries(options.properties.map(item => [nameOf(item), ts.isPropertyAssignment(item) ? item.initializer.getText().replaceAll('"', "'") : '']))
        const wanted = given.redirect === "'manual'" && given.credentials === "'omit'" && (given.method === undefined || given.method === "'GET'")
        if (wanted && Object.keys(given).every(key => ['url', 'redirect', 'credentials', 'method'].includes(key))) return
      }
    }
    problems.push("site-watch.ts 只能写 net.isOnline() 和 net.request({ url, redirect: 'manual', credentials: 'omit' })，选项直接写在里面。")
  })
  return problems
}

it('巡检联网只有一种写法', () => {
  expect(watchProblems("import { net } from 'electron'; if (net.isOnline()) net.request({ method: 'GET', url, redirect: 'manual', credentials: 'omit' })")).toEqual([])
  for (const code of ['net.request(url)', 'net.request(options)', "net.request({ url, redirect: 'follow', credentials: 'omit' })", "net.request({ url, redirect: 'manual' })", "net.request({ ...more, url, redirect: 'manual', credentials: 'omit' })",
    "net.request({ url, redirect: 'manual', credentials: 'omit', method: 'POST' })", "net.request({ url, redirect: 'manual', credentials: 'omit', useSessionCookies: true })", 'net.fetch(url)', 'const other = net', 'const { request } = net']) {
    expect(watchProblems(code), code).not.toEqual([])
  }
  expect(watchProblems(files[main + 'site-watch.ts'] ?? '')).toEqual([])
})

/** 草稿和备份能引用到的后台文件，连同它们再引用的，都只能是这几份：没有一份能发话、派活。 */
const quiet = ['record-backup.ts', 'record-quiet.ts', 'write-gate.ts', 'draft-store.ts', 'project-store.ts', 'project-commands.ts', 'committee-proposal.ts', 'roles.ts']
const loud = /^(?:say|send|sendInputEvent|dispatch|createThing|startStage|resume|spawn|spawnSync|execFile|execFileSync|fork)$/u
function quietProblems(all: Files) {
  const problems: string[] = [], seen = new Set<string>()
  const follow = (name: string, from: string) => {
    if (seen.has(name) || all[main + name] === undefined) return
    if (!quiet.includes(name)) { problems.push(`${from} 引用了 ${name}：草稿和备份绝不能自己发话、派活。要用的东西由 main.ts 传进来；确认它发不了话的，加进这里的名单。`); return }
    seen.add(name)
    const own = name === 'record-backup.ts' || name === 'draft-store.ts'
    walk(name, all[main + name]!, node => {
      if (ts.isStringLiteralLike(node)) {
        const parent = node.parent
        const types = ts.isImportDeclaration(parent) && parent.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword || ts.isExportDeclaration(parent) && parent.isTypeOnly || ts.isLiteralTypeNode(parent)
        const loads = ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isCallExpression(parent) && (parent.expression.kind === ts.SyntaxKind.ImportKeyword || parent.expression.getText() === 'require')
        if (loads && !types && node.text.startsWith('./')) follow(node.text.slice(2), name)
        if (loads && /^(?:node:)?child_process$/u.test(node.text)) problems.push(`${name} 不能另外起程序。`)
      }
      // 从外面传进来的发送函数，引用上看不出来，按名字拦。
      if (own && ts.isCallExpression(node)) {
        const called = ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : node.expression.getText()
        if (loud.test(called)) problems.push(`${name} 叫了 ${called}()：草稿和备份绝不能自己发话、派活。`)
      }
    })
  }
  follow('record-backup.ts', '')
  follow('draft-store.ts', '')
  return problems
}

it('草稿和备份碰不到任何发话、派活的函数', () => {
  const store = { 'src/main/project-store.ts': files['src/main/project-store.ts']!, 'src/main/groups.ts': '' }
  expect(quietProblems({ ...store, 'src/main/draft-store.ts': "import type { Groups } from './groups.ts'; import { groupId } from './project-store.ts'; store.save(a)" })).toEqual([])
  for (const code of ["import { Groups } from './groups.ts'", "export { Groups } from './groups.ts'", "await import('./groups.ts')", "import { spawn } from 'node:child_process'", 'this.options.say(key, text)', 'dispatch(job)']) {
    expect(quietProblems({ ...store, 'src/main/draft-store.ts': code }), code).not.toEqual([])
    expect(quietProblems({ ...store, 'src/main/record-backup.ts': code }), code).not.toEqual([])
  }
  // 绕一层也算。
  expect(quietProblems({ 'src/main/groups.ts': '', 'src/main/project-store.ts': "import './groups.ts'", 'src/main/draft-store.ts': "import './project-store.ts'" })).not.toEqual([])
  // 备份和草稿还没写时，先守住它们一定会用到的存取。
  expect(quietProblems({ ...files, 'src/main/draft-store.ts': files['src/main/draft-store.ts'] ?? "import './project-store.ts'" })).toEqual([])
})

const technical = /提交号|分支|仓库|进程|哈希|摘要|token|commit|SHA|回滚|部署|脚本|命令行|接口|超时|退出码|沙箱/iu
const plain = (text: string) => !technical.test(text.replace(/\{\w+\}/gu, ''))
/** 6.0 以前就有的，只许减少：改好一条就从这里删一条，不许往里加。 */
const owed = ['model.processEndpoint', 'model.tokens', 'rail.branch', 'dispatch.accept.raw.reply', 'dispatch.rolesNone', 'dispatch.roleContextHelp', 'dispatch.context.tip',
  'dispatch.compact.tip', 'dispatch.projectRoles.limit', 'dispatch.reason.network', 'dispatch.changes.place.branch', 'dispatch.changes.note.stale.branch', 'dispatch.changes.draft.branch',
  'dispatch.changes.say.branch', 'dispatch.changes.say.stale.branch', 'usage.note', 'chat.agent.not-installed', 'chat.error.not-installed', 'chat.error.timeout', 'chat.error.launch',
  'monitor.processCount', 'monitor.processUnavailable', 'monitor.processCli', 'monitor.processAgent', 'explain.fail.timeout', 'explain.usageValue', 'monitor.usageTokens', 'monitor.origin.exec', 'monitor.view.repo']

it('界面文字里没有技术词，新加的文字文件也算', () => {
  expect(plain('已提交「{title}」（{sha}）')).toBe(true)
  expect(plain('检查的进程退出了')).toBe(false)
  const modules = import.meta.glob<Record<string, unknown>>('../src/renderer/workbench/locales/*.ts', { eager: true })
  const texts = Object.values(modules).flatMap(module => Object.values(module)).filter(value => typeof value === 'object' && value !== null).flatMap(value => Object.entries(value))
  expect(texts.length).toBeGreaterThan(1000)
  const found = new Set(texts.filter(([, text]) => typeof text === 'string' && !plain(text)).map(([key]) => key))
  expect([...found].filter(key => !owed.includes(key)), '这几条用了技术词：换成不懂技术的人看得懂的说法').toEqual([])
  expect(owed.filter(key => !found.has(key)), '这几条已经改好了：从 owed 里删掉').toEqual([])
})

/** 6.0 新加的后台模块里，这几项原样显示给他看。 */
const shown = ['why', 'what', 'effect', 'blocked']
const fresh = ['project-store', 'project-commands', 'project-ipc', 'project-check', 'release', 'site-watch', 'record-backup', 'draft-store', 'reminders', 'limits'].map(name => `${main}${name}.ts`)
function jargon(file: string, code: string, also?: string) {
  const problems: string[] = []
  walk(file, code, (node, source) => {
    const reason = also !== undefined && ts.isVariableDeclaration(node) && nameOf(node) === also && node.initializer !== undefined
    if (!reason && !(ts.isPropertyAssignment(node) && shown.includes(nameOf(node)))) return
    const look = (part: ts.Node) => {
      if ((ts.isStringLiteralLike(part) || ts.isTemplateHead(part) || ts.isTemplateMiddle(part) || ts.isTemplateTail(part)) && !plain(part.text)) problems.push(`${file}:${source.getLineAndCharacterOfPosition(part.getStart()).line + 1} ${part.text}`)
      // 退出码、信号名这类填进来的值，字面上看不出来。
      if (reason && ts.isTemplateSpan(part)) problems.push(`${file}:${source.getLineAndCharacterOfPosition(part.getStart()).line + 1} 不要把 ${part.expression.getText()} 填进去，换成大白话`)
      ts.forEachChild(part, look)
    }
    look(node.initializer!)
  })
  return problems
}

it('后台写给他看的原因里也没有技术词', () => {
  expect(jargon('a.ts', "const a = { state: 'failed', why: ok ? '好了' : `${name}的进程退出了` }")).toHaveLength(1)
  expect(jargon('a.ts', "const a = { why: '没有合回', state: 'commit' }")).toEqual([])
  expect(fresh.flatMap(file => files[file] === undefined ? [] : jargon(file, files[file]))).toEqual([])
  // 检查没跑起来的原因是 runCheck 里的 reason，接在检查输出前面给他看。
  for (const bad of ['`检查没能跑起来（退出码 ${code}）。`', "ok ? '好了' : `被结束了（${killed}）。`", "'检查的进程没了'"]) expect(jargon('a.ts', `const reason = ${bad}`, 'reason'), bad).not.toEqual([])
  const check = files[main + 'automations.ts']!
  expect(check.match(/const reason = /gu), 'runCheck 里的原因换了名字，这里跟着改').toHaveLength(1)
  expect(jargon('automations.ts', check, 'reason')).toEqual([])
})

it('上线步骤怎么写：群规矩和写进新项目的那份，关键的几句两边都有', () => {
  // 以前立的项目只看得到群规矩。只改一边，另一边就照旧写法写，到第一次退回才失败。
  for (const words of ['git push --force origin 分支名', 'git push --force origin HEAD:refs/heads/release', '网站从哪个分支发布要在平台后台改', '不推代码退回，用平台自己的上线和退回命令',
    '写成完整位置的软链接（symlink），网页里的网址不算', '第一次上线前就', '推送失败要让步骤也失败，不要在后面加 || true', 'git submodule update --init', 'curl --max-time 20',
    '写进网站，比如放一个 version.txt 或者写在页面里，核实时到网站上找这个编号', '只看打不打得开、只看远端的编号、拿写死的字或 package.json 的版本号去比，都分不出'])
    for (const name of ['groups.ts', 'committee-build.ts']) expect.soft(files[main + name], `${name} 里少了「${words}」，两份要一起改`).toContain(words)
})

it('界面不引用只给后台用的摘要', () => {
  const names = ['src/renderer', 'src/shared'].flatMap(dir => readdirSync(dir, { recursive: true }).map(name => join(dir, String(name)))).filter(name => /\.tsx?$/u.test(name) && existsSync(name))
  const users = names.filter(name => /from '[^']*\/consent\.ts'/u.test(readFileSync(name, 'utf8')))
  expect(users, '摘要由后台算好交给界面，界面和共用文件不自己算：consent.ts 会把后台才有的 node:crypto 带进界面').toEqual([])
})

/** 用 release-fixture 真跑上线步骤的测试，it 都要先写明只在 Mac 上跑。 */
const macOnly = (code: string) => !/from '[^']*\/release-fixture\.ts'/u.test(code) || (/^const it = test\.skipIf\(process\.platform !== 'darwin'\)$/mu.test(code) && !/^test[.(]/mu.test(code))
it('真跑上线步骤的测试都写明只在 Mac 上跑', () => {
  const from = "import { setup } from './release-fixture.ts'\n", skip = "const it = test.skipIf(process.platform !== 'darwin')\n"
  expect([macOnly(from + "it('甲')"), macOnly(from + skip + "test('甲')"), macOnly(from + skip + "it('甲')"), macOnly("it('甲')")]).toEqual([false, false, true, true])
  const specs = readdirSync('tests', { recursive: true }).map(name => join('tests', String(name))).filter(name => /\.spec\.tsx?$/u.test(name) && name !== join('tests', 'project-guards.spec.ts'))
  expect(specs.filter(name => !macOnly(readFileSync(name, 'utf8'))), "步骤用 macOS 自带的 zsh 跑，云端的 Linux 上没有。照 release.spec.ts 开头改：从 vitest 引入 it as test，再写 const it = test.skipIf(process.platform !== 'darwin')，用例都用这个 it").toEqual([])
})

it('打开时先停掉留下的 Claude，再查没送到的话', () => {
  const code = files[main + 'main.ts']!, at = ['groups.stopLeft()', 'drafts.settle(', 'groups.resume()'].map(words => code.indexOf(words))
  expect(at.every(place => place > 0), '这三步都要在 main.ts 的 openRecords 里').toBe(true)
  expect(at, '留下的 Claude 还活着，查完以后才读到那句，就会又放进「没发出去」又被做掉：stopLeft 要排在 drafts.settle 前面').toEqual([...at].sort((a, b) => a - b))
})

/** 选填的口子忘了接，类型检查不报，功能却没有了。右边几样只有测试才改。 */
it.each([['Groups', 'groups.ts', 'GroupsOptions', ['copiesRoot', 'now', 'idleMs', 'lostMs', 'shutdownMs', 'writesMs']], ['Stages', 'project-stage.ts', 'Options', ['now']]] as const)('主程序创建 %s 时，选填的口子一个不漏', (name, file, type, testOnly) => {
  const optional: string[] = [], given: string[] = []
  walk(file, files[main + file]!, node => { if (ts.isInterfaceDeclaration(node) && nameOf(node) === type) optional.push(...node.members.filter(one => one.questionToken).map(nameOf)) })
  walk('main.ts', files[main + 'main.ts']!, node => {
    const [first] = ts.isNewExpression(node) && node.expression.getText() === name ? node.arguments ?? [] : []
    if (first && ts.isObjectLiteralExpression(first)) given.push(...first.properties.map(nameOf))
  })
  expect(optional.length).toBeGreaterThan(3)
  expect(given.length).toBeGreaterThan(5)
  expect(optional.filter(one => !given.includes(one)), `src/main/main.ts 的 new ${name}({ … }) 里漏接了这几样`).toEqual(testOnly.filter(one => optional.includes(one)))
})
