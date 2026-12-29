/**
 * 6.0 一直要守着的几条。对应的文件还没写的，文件一出现就开始查；每条查法都先拿写错的样子试过，确认拦得住。
 * 谁能联网由 network-boundary.test.cjs 守：没登记的文件一联网就过不了，这里只管巡检联网的写法。
 */
import { existsSync, globSync, readdirSync, readFileSync } from 'node:fs'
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
const owed = ['model.processEndpoint', 'model.tokens', 'rail.branch', 'dispatch.rolesNone', 'dispatch.roleContextHelp',
  'chat.agent.not-installed', 'chat.error.not-installed', 'chat.error.timeout', 'chat.error.launch',
  'monitor.processCount', 'monitor.processUnavailable', 'monitor.processCli', 'monitor.processAgent', 'explain.fail.timeout', 'monitor.origin.exec', 'monitor.view.repo']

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
const fresh = ['project-store', 'project-commands', 'record-backup', 'draft-store', 'reminders'].map(name => `${main}${name}.ts`)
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
})

it('新项目不再要求配置旧版上线命令，分阶段计划仍然保留', () => {
  const build = files[main + 'committee-build.ts']!
  expect(build).not.toMatch(/commandRules|commandFile|项目命令\.json|git push --force|监控台里点|巡检/u)
  for (const words of ['只做第一阶段', '## 实施计划', '验收标准', '逐条说明结果和依据']) expect(build).toContain(words)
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
  // 只找测试源码，避免递归进并行用例随时会删除的 .临时-* 项目。
  const specs = globSync('tests/**/*.spec.{ts,tsx}').filter(name => name !== join('tests', 'project-guards.spec.ts'))
  expect(specs.filter(name => !macOnly(readFileSync(name, 'utf8'))), "步骤用 macOS 自带的 zsh 跑，云端的 Linux 上没有。照 release.spec.ts 开头改：从 vitest 引入 it as test，再写 const it = test.skipIf(process.platform !== 'darwin')，用例都用这个 it").toEqual([])
})

it('先恢复再读立项，不启动群、旧群迁移或手机指令', () => {
  const code = files[main + 'main.ts']!, opening = code.slice(code.indexOf('async function openRecords'))
  const at = ['backup.beforeStart()', 'await committee.initialize()'].map(word => opening.indexOf(word))
  expect(at.every(place => place > 0)).toBe(true)
  expect(at).toEqual([...at].sort((a, b) => a - b))
  expect(code).not.toMatch(/new (?:Rooms|PhoneOrders|Groups|Dispatch|Stages|Releases|Limits|SiteWatch|Automations|Previews|PageShots|ProjectChecks|ProjectCalls)\(/u)
  expect(code).not.toMatch(/migrate\(root\)|rooms\.|roomCall\(/u)
  for (const word of ['agentQuotas(', 'disabled: () => settings.disabled', 'copyOrigins(root)', 'committee.working()', 'committee.waiting()']) expect(code).toContain(word)
})

it('主进程和预加载都不提供群聊动作', () => {
  for (const file of ['main.ts', 'monitor-preload.ts']) expect(files[main + file]).not.toMatch(/['"]room-|monitor:group-changed/u)
})

it('打包和成品检查共用当前的委员会、项目、今日分工和群聊动作清单', () => {
  const build = readFileSync('scripts/build.sh', 'utf8'), smoke = readFileSync('scripts/smoke-test', 'utf8')
  const inventory = JSON.parse(readFileSync('tests/fixtures/monitor-ipc.json', 'utf8'))
  for (const prefix of ['committee', 'project', 'daily', 'room']) {
    const key = prefix + 'Actions', count = inventory[key].length
    expect(build, '打包时检查的动作数要与 monitor-ipc.json 一致').toContain('new Set(' + key + ').size !== ' + count)
    expect(smoke, '成品要逐项核对主进程和预加载脚本里的动作').toContain("('" + prefix + "',")
  }
  expect(build + smoke).not.toMatch(/preview-ipc|agent-monitor\.preview|did-frame-finish-load/u)
})

/** 群里的「@」点的是岗位。@codex/ui 这种包名不算。 */
const helperNamed = (code: string) => code.match(/@(?:Codex|Antigravity|Claude Code)(?![\w/-])/giu) ?? []
it('给人看的文字、群规矩和提示里点名只写岗位，后台和界面都算', () => {
  expect([helperNamed("'加上 @Codex 再发一次'"), helperNamed('`想换就 @antigravity 说一遍`'), helperNamed("'@Claude Code 点名时'")].map(found => found.length)).toEqual([1, 1, 1])
  expect(["import '@codex/ui'", "'加上 @核心开发 再发一次'"].flatMap(helperNamed)).toEqual([])
  const page = ['src/shared', 'src/renderer/workbench'].flatMap(root => readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter(name => /\.tsx?$/u.test(name)).map(name => [join(root, name), readFileSync(join(root, name), 'utf8')] as const))
  expect(page.length).toBeGreaterThan(50)
  expect([...Object.entries(files), ...page].flatMap(([file, code]) => helperNamed(code).map(found => `${file}：${found}`)),
    '群里只认岗位名，@ 哪家助手不算点名。写「@岗位名」，要列出现在能点的岗位用 group-quota.ts 的 callable()').toEqual([])
})

it('项目说明和使用说明保留现行备份入口', () => {
  const guide = readFileSync('使用说明.md', 'utf8'), docs = readFileSync('docs/项目说明.md', 'utf8')
  for (const text of [guide, docs]) expect.soft(text).not.toMatch(/backup-restore|`backup-now`/u)
  for (const action of ['project-backups', 'project-backup-now', 'project-restore']) expect.soft(docs).toContain(action)
})
