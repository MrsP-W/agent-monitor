// Exercise the release entry points with private app directories and simulated Launch Services.
const assert = require('node:assert/strict')
const { spawnSync } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')

const { command } = require('./command.ts')
require('./network-boundary.test.cjs')

const macOnly = { skip: process.platform !== 'darwin' && '需要 macOS 打包工具及原子交换' }
const appName = 'Agent 监控台.app'

// 源码包没有 .git 时按目录枚举，跳过依赖、构建产物和工作树。
function releaseFiles(cwd) {
  if (fs.existsSync(path.join(cwd, '.git'))) {
    const listed = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd, encoding: 'utf8' })
    const files = listed.status === 0 ? [...new Set(listed.stdout.split('\0').filter(Boolean))].filter(file => fs.existsSync(path.join(cwd, file))) : []
    if (files.length > 0) return files
  }
  const skip = new Set(['.git', 'node_modules', 'out', 'build', 'dist', 'coverage', '.vite', '.burn-wt', '.claude'])
  const files = []
  const walk = dir => {
    for (const entry of fs.readdirSync(path.join(cwd, dir), { withFileTypes: true })) {
      const rel = dir ? dir + '/' + entry.name : entry.name
      if (entry.isDirectory()) { if (!skip.has(entry.name) && !entry.name.endsWith('.app')) walk(rel) } else if (entry.isFile() && entry.name !== '.DS_Store' && !entry.name.endsWith('.log')) files.push(rel)
    }
  }
  walk('')
  return files
}

test('公开内容不带个人主目录路径，敏感词不内置', () => {
  const cwd = path.resolve(__dirname, '..')
  const allowed = new Set(['alice', 'bob', 'me', 'demo', 'test', '小明', 'Shared'])
  const violations = []
  const files = releaseFiles(cwd)
  assert.ok(files.includes('src/main/explain-sensitive.ts'), '没有枚举到源码文件，检查会空跑')
  for (const file of files) {
    if (/\.(?:png|jpe?g|icns|car|ico|node|zip|woff2?)$/iu.test(file)) continue
    const contents = fs.readFileSync(path.join(cwd, file), 'utf8')
    for (const [found, user] of contents.matchAll(/\/Users\\?\/([\p{L}\p{N}._-]+)/gu)) {
      if (!allowed.has(user)) violations.push(file + '：' + found + ' 是个人主目录，测试改用 /Users/alice 之类合成路径，文档写相对仓库根目录的说明。')
    }
    if (file === 'src/main/explain-sensitive.ts' && /\bbusiness[T]erms\b/u.test(contents)) {
      violations.push(file + '：请删除内置词表，使用设置中的 sensitiveWords。')
    }
  }
  assert.deepEqual(violations, [])
})

function fixture(t) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-release-')))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const src = path.join(cwd, 'scripts')
  fs.mkdirSync(src, { recursive: true })
  fs.copyFileSync(path.join(__dirname, '../scripts/build.sh'), path.join(src, 'build.sh'))
  fs.copyFileSync(path.join(__dirname, '../version'), path.join(cwd, 'version'))
  const output = path.join(cwd, 'output')
  const target = path.join(output, 'Agent 监控台.app')
  fs.mkdirSync(output)
  function build() {
    const env = { ...process.env, OUTPUT_DIR: output }
    delete env.APP_NAME
    return spawnSync(path.join(src, 'build.sh'), [], { cwd: output, encoding: 'utf8', env })
  }
  return { cwd, src, output, target, build }
}

test('已有成品保持原样', macOnly, t => {
  const { output, target, build } = fixture(t)
  fs.mkdirSync(target, { recursive: true })
  fs.writeFileSync(path.join(target, 'marker'), '旧版')
  const result = build()
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /目标已存在/)
  assert.deepEqual(fs.readdirSync(output), [path.basename(target)])
  assert.equal(fs.readFileSync(path.join(target, 'marker'), 'utf8'), '旧版')
})

test('许可汇总过期时在打包前中止', macOnly, t => {
  const { src, output, build } = fixture(t)
  fs.writeFileSync(path.join(src, 'third-party-notices.mjs'),
    "if (process.argv[2] !== '--check') throw Error('缺少核对参数'); console.error('许可汇总过期'); process.exit(23)")
  const result = build()
  assert.equal(result.status, 23, result.stderr)
  assert.match(result.stderr, /许可汇总过期/)
  assert.deepEqual(fs.readdirSync(output), [])
})

test('Electron 模板损坏时清除复制到一半的成品和暂存目录', macOnly, t => {
  const { cwd, output, build } = fixture(t)
  fs.writeFileSync(path.join(cwd, 'scripts/third-party-notices.mjs'), '')
  const electron = path.join(cwd, 'node_modules/electron')
  fs.mkdirSync(path.join(electron, 'dist/Electron.app/Contents'), { recursive: true })
  fs.writeFileSync(path.join(electron, 'package.json'), '{}')
  const result = build()
  assert.notEqual(result.status, 0)
  assert.match(result.stdout + result.stderr, /Info\.plist/)
  assert.deepEqual(fs.readdirSync(output), [])
})

function script(file, body) {
  command(file, '#!/bin/sh\nset -eu\n' + body + '\n')
}

function checkFixture(t, kernel) {
  const { cwd, src } = fixture(t)
  fs.copyFileSync(path.join(__dirname, '../scripts/check.sh'), path.join(src, 'check.sh'))
  const bin = path.join(cwd, 'bin')
  fs.mkdirSync(bin)
  script(path.join(bin, 'uname'), 'echo "$KERNEL"')
  script(path.join(bin, 'node'), 'echo "node $*" >> "$LOG"')
  script(path.join(bin, 'pnpm'), 'echo "pnpm $*" >> "$LOG"')
  script(path.join(src, 'smoke-test'), 'echo "static $1" >> "$LOG"')
  const log = path.join(cwd, 'calls')
  return (...args) => {
    const result = spawnSync(path.join(src, 'check.sh'), args, {
      cwd, encoding: 'utf8', env: { ...process.env, PATH: bin + ':' + process.env.PATH, KERNEL: kernel, LOG: log },
    })
    assert.equal(result.status, 0, result.stderr)
    return fs.readFileSync(log, 'utf8').trim().split('\n')
  }
}

test('外部成品仅交给静态检查，动态测试拒绝外部路径', () => {
  const result = spawnSync(process.execPath, [path.join(__dirname, 'security-test.cjs'), '外部成品.app'], { encoding: 'utf8' })
  assert.equal(result.status, 2)
  assert.match(result.stderr, /check\.sh/)
})

test('check.sh 的外部成品参数不会传给 Node', t => {
  const calls = checkFixture(t, 'Darwin')('外部成品.app')
  assert.deepEqual(calls.filter(call => call.includes('外部成品.app')), ['static 外部成品.app'])
  const nodeCalls = calls.filter(call => call.startsWith('node '))
  assert.equal(nodeCalls.length, 2)
  assert.equal(nodeCalls[1], 'node scripts/third-party-notices.mjs --check')
  assert.match(nodeCalls[0], /^node --test .*release-test\.cjs$/)
})

test('双路径检查把待检包交给冒烟检查，并把两个路径交给项目对照脚本', t => {
  const calls = checkFixture(t, 'Darwin')('候选 应用.app', '参考 应用.app')
  assert.equal(calls[1], 'static 候选 应用.app')
  assert.match(calls[2], /^node .*\/scripts\/compare-products\.mjs 候选 应用\.app 参考 应用\.app$/)
  assert.deepEqual(calls.slice(3), ['node scripts/third-party-notices.mjs --check', 'pnpm run typecheck', 'pnpm exec vitest run'])
})

test('成品对照保留作用域、属性、逻辑、字形绑定和 CSS 层叠顺序', t => {
  const { cwd } = fixture(t)
  const apps = ['候选.app', '参考.app'].map(name => path.join(cwd, name))
  const dirs = apps.map(app => path.join(app, 'Contents/Resources/app'))
  const html = '<style>@font-face{font-family:A;src:url(data:font/woff;base64,YQ==)}' +
    '@keyframes pulse{to{opacity:1}}.row[data-active]{color:red}.row{color:blue}</style>' +
    '<script type="module">button.focus();button.setAttribute("aria-label","菜单");throw Error("中文")</script>'
  for (const [i, dir] of dirs.entries()) {
    fs.mkdirSync(dir, { recursive: true })
    fs.mkdirSync(path.join(dir, '../../MacOS'))
    fs.writeFileSync(path.join(dir, '../../MacOS/group-speech'), '语音助手')
    for (const name of ['package.json', 'model-schemas.json', 'tray-icon.png', 'codex-session-tree.node']) fs.writeFileSync(path.join(dir, name), '{}')
    for (const name of ['float.html', 'float-glass.node']) fs.writeFileSync(path.join(dir, name), '浮标')
    for (const name of ['main', 'preload', 'monitor-usage-worker', 'model-resolver', 'float-preload']) {
      const local = i ? 'oldName' : 'newName'
      fs.writeFileSync(path.join(dir, name + '.cjs'), '// source ' + i + '\n' +
        'function check(' + local + '){return ' + local + '.value+1} module.exports=check;throw Error("unexpected execution")')
    }
    fs.writeFileSync(path.join(dir, 'renderer.html'), html)
  }
  const compare = () => spawnSync(process.execPath, [path.join(__dirname, '../scripts/compare-products.mjs'), apps[0], dirs[1]], { encoding: 'utf8' })
  const equal = compare()
  assert.equal(equal.status, 0, equal.stderr)
  fs.writeFileSync(path.join(dirs[0], 'renderer.html'), html.replace('button.focus();', ''))
  const missingCall = compare()
  assert.equal(missingCall.status, 1)
  assert.deepEqual(missingCall.stderr.match(/^✗ [^，\n]+/gm), ['✗ 渲染脚本'])
  fs.writeFileSync(path.join(dirs[0], 'renderer.html'), html.replace('YQ==', 'Yg==')
    .replace('pulse', 'other').replace('data-active', 'data-selected').replace('菜单', '选择').replace('aria-label', 'aria-live'))
  const main = path.join(dirs[0], 'main.cjs')
  fs.writeFileSync(main, fs.readFileSync(main, 'utf8').replace('.value+1', '.other+2'))
  fs.writeFileSync(path.join(dirs[0], 'codex-session-tree.node'), 'changed')
  for (const name of ['float.html', 'float-glass.node', 'float-preload.cjs']) fs.writeFileSync(path.join(dirs[0], name), 'changed')
  fs.writeFileSync(path.join(dirs[0], '../../MacOS/group-speech'), '修改过的助手')
  const changed = compare()
  assert.equal(changed.status, 1)
  for (const label of ['CSS 选择器', '@keyframes', '@font-face', 'data URL', '中文字符串', 'data-/aria-', 'main.cjs', 'codex-session-tree.node', 'group-speech', '渲染脚本', 'float.html', 'float-glass.node', 'float-preload.cjs']) {
    assert.ok(changed.stderr.includes(label), label)
  }
  fs.writeFileSync(path.join(dirs[0], 'renderer.html'), html.replace('.row[data-active]{color:red}.row{color:blue}',
    '.row{color:blue}.row[data-active]{color:red}'))
  const reordered = compare()
  assert.match(reordered.stderr, /CSS 声明、层叠顺序和动画内容/)
  assert.doesNotMatch(reordered.stderr, /CSS 选择器/)
})

test('非 macOS 无参数检查跳过打包测试并保留项目类型检查和监控测试', t => {
  const calls = checkFixture(t, 'Linux')()
  assert.deepEqual(calls, ['node scripts/third-party-notices.mjs --check', 'pnpm run typecheck', 'pnpm exec vitest run'])

})

test('进程控制按路径退出所有标识，已移走的包可按进程名称发现', () => {
  const text = fs.readFileSync(path.join(__dirname, '../scripts/install-app-control.sh'), 'utf8')
  const code = text.split("<<'JXA'\n")[1].split('\nJXA')[0]
  const target = '/安装/' + appName
  const moved = '/已移走/' + appName
  const other = '/其他/' + appName
  const nil = { isNil: () => true }
  const app = (location, id) => ({
    bundleIdentifier: id, localizedName: 'Agent 监控台', isTerminated: false,
    bundleURL: location ? { isNil: () => false, URLByResolvingSymlinksInPath: { path: location } } : nil,
    get terminate() { this.isTerminated = true; return true },
  })
  const apps = [app(target, '旧标识'), app(target, '新标识'), app(moved, '旧标识'), app(other, '新标识'), app(null, '新标识')]
  const array = items => ({ count: items.length, objectAtIndex: i => items[i] })
  const context = {
    ObjC: { import() {}, unwrap: value => value },
    $: {
      NSWorkspace: { sharedWorkspace: { runningApplications: array(apps) } },
      NSRunningApplication: { runningApplicationsWithBundleIdentifier: id => array(apps.filter(a => a.bundleIdentifier === id)) },
      NSBundle: { bundleWithURL: url => url === apps[2].bundleURL ? nil : { isNil: () => false, infoDictionary: nil } },
    },
  }
  const run = require('node:vm').runInNewContext(code + '\nrun', context)
  assert.deepEqual(JSON.parse(run(['running', target, '新标识'])).sort(), [target, moved, other].sort())
  run(['quit', target])
  assert.deepEqual(apps.map(a => a.isTerminated), [true, true, false, false, false])
})

function installation(t) {
  const { cwd, src } = fixture(t)
  for (const file of ['install.sh', 'install-macos.py']) fs.copyFileSync(path.join(__dirname, "../scripts", file), path.join(src, file))
  const apps = path.join(cwd, 'Applications')
  const target = path.join(apps, appName)
  const backups = path.join(apps, '.agent-monitor-backups')
  const source = path.join(cwd, '候选.app')
  const controlLog = path.join(cwd, 'control.log')
  fs.mkdirSync(apps)
  fs.writeFileSync(controlLog, '')
  script(path.join(src, 'smoke-test'), 'test -f "$1/label"')
  // 同一时刻只有一个监控台进程，分别记录内存中的标识和启动路径。
  const active = path.join(cwd, '运行中的标识')
  const oldId = 'test.monitor.legacy'
  const newId = 'test.monitor.candidate'
  script(path.join(src, 'install-app-control.sh'), [
    'label=已移走; if [ -f "$2/label" ]; then label=$(cat "$2/label"); fi',
    'if [ "$1" = quit ]; then',
    '  test "$#" -eq 2 || { echo "退出进程只需要路径" >&2; exit 19; }',
    'else',
    '  expected="$OLD_ID"; if [ "$label" = new ]; then expected="$NEW_ID"; fi',
    '  test "$3" = "$expected" || { echo "进程标识错误：$3" >&2; exit 19; }',
    'fi',
    'if [ "$1" = running ]; then echo "$RUNNING"; exit; fi',
    'action="$1-$label"',
    'echo "$action" >> "$LOG"',
    'if [ "${KILL_AT:-}" = "$action" ]; then kill -KILL "$PPID"; exit; fi',
    'if [ "$1" = quit ]; then',
    '  if [ -f "$ACTIVE" ] && [ "$(cat "$ACTIVE.path")" = "$2" ]; then',
    '    if [ "${FAIL_QUIT_NEW:-}" = yes ] && [ "$(cat "$ACTIVE")" = "$NEW_ID" ]; then exit 18; fi',
    '    rm "$ACTIVE" "$ACTIVE.path"',
    '  fi',
    'else',
    '  if [ -f "$ACTIVE" ]; then',
    '    test "$(cat "$ACTIVE")" = "$3" && test "$(cat "$ACTIVE.path")" = "$2" || { echo "旧进程仍在运行" >&2; exit 20; }',
    '  fi',
    '  echo "$3" > "$ACTIVE"; echo "$2" > "$ACTIVE.path"',
    'fi',
    'if [ "${FAIL_AT:-}" = "$action" ] || [ "${FAIL_ALSO:-}" = "$action" ]; then exit 17; fi',
  ].join('\n'))
  function bundle(dir, label) {
    fs.mkdirSync(path.join(dir, 'Contents'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'label'), label)
    fs.writeFileSync(path.join(dir, 'Contents/Info.plist'),
      '<plist version="1.0"><dict><key>CFBundleExecutable</key><string>Monitor</string>' +
      '<key>CFBundleIdentifier</key><string>' + (label === 'new' ? newId : oldId) + '</string></dict></plist>')
  }
  bundle(source, 'new')
  const macos = path.join(source, 'Contents/MacOS')
  fs.mkdirSync(macos, { recursive: true })
  const executable = path.join(macos, 'Monitor')
  // Header-only Mach-O fixtures let the real lipo inspect both supported architectures.
  const slices = [['arm64', 0x0100000c, 0], ['x86_64', 0x01000007, 3]].map(([name, cpu, subtype]) => {
    const file = path.join(cwd, name)
    const header = Buffer.alloc(32)
    const words = [0xfeedfacf, cpu, subtype, 2]
    words.forEach((word, i) => header.writeUInt32LE(word, 4 * i))
    fs.writeFileSync(file, header)
    return file
  })
  const fat = spawnSync('/usr/bin/lipo', [...slices, '-create', '-output', executable], { encoding: 'utf8' })
  assert.equal(fat.status, 0, fat.stderr)
  fs.chmodSync(executable, 0o755)
  function install(extra = {}, input = source) {
    return spawnSync(path.join(src, 'install.sh'), [input], {
      cwd, encoding: 'utf8',
      env: { ...process.env, MONITOR_APPLICATIONS_DIR: apps, LOG: controlLog, ACTIVE: active, OLD_ID: oldId, NEW_ID: newId, RUNNING: '[]', ...extra },
    })
  }
  return { src, apps, target, backups, source, executable, install, bundle, oldId, newId,
    runOld: (location = target) => {
      fs.writeFileSync(active, oldId)
      fs.writeFileSync(active + '.path', location)
    }, runningId: () => fs.readFileSync(active, 'utf8').trim(),
    calls: () => fs.readFileSync(controlLog, 'utf8').trim().split('\n').filter(Boolean) }
}

test('不兼容的可执行架构在退出或替换旧版前被拒绝', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const ino = fs.statSync(f.target).ino
  const ppc = Buffer.alloc(32)
  ppc.writeUInt32LE(0xfeedfacf)
  ppc.writeUInt32LE(0x01000012, 4)
  ppc.writeUInt32LE(2, 12)
  fs.writeFileSync(f.executable, ppc)
  const result = f.install()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /不支持本机架构/)
  assert.deepEqual(f.calls(), [])
  assert.equal(fs.statSync(f.target).ino, ino)
  assert.deepEqual(fs.readdirSync(f.backups), [])
})

test('旧标识在运行时，新标识启动失败会原子换回原包并按旧标识重新打开', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const ino = fs.statSync(f.target).ino
  f.runOld()
  const result = f.install({ FAIL_AT: 'open-new' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /已回退并重新打开旧版/)
  assert.deepEqual(f.calls(), ['quit-old', 'open-new', 'quit-new', 'open-old'])
  assert.equal(f.runningId(), f.oldId)
  assert.equal(fs.statSync(f.target).ino, ino)
  assert.deepEqual(fs.readdirSync(f.backups), [])
})

test('回退时旧版也打不开，仍结清恢复记录，下次能直接装上新版', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  f.runOld()
  const result = f.install({ FAIL_AT: 'open-new', FAIL_ALSO: 'open-old' })
  assert.equal(result.status, 1, result.stderr)
  assert.match(result.stderr, /没能重新打开，请手动打开/)
  assert.equal(fs.readFileSync(path.join(f.target, 'label'), 'utf8'), 'old')
  assert.equal(fs.existsSync(path.join(f.backups, '.pending')), false)
  const retry = f.install()
  assert.equal(retry.status, 0, retry.stderr)
  assert.equal(fs.readFileSync(path.join(f.target, 'label'), 'utf8'), 'new')
})

test('已安装旧版的 Info.plist 读不出标识时，按新包标识查进程，仍能装上新版', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  fs.rmSync(path.join(f.target, 'Contents/Info.plist'))
  const result = f.install()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(fs.readFileSync(path.join(f.target, 'label'), 'utf8'), 'new')
  assert.equal(f.runningId(), f.newId)
})

for (const [at, published] of [['quit-old', false], ['open-new', true]]) {
  test('安装在' + (published ? '交换后' : '交换前') + '被强制终止时正式路径仍在，重试保留原版备份', macOnly, t => {
    const f = installation(t)
    f.bundle(f.target, 'old')
    const old = fs.statSync(f.target).ino
    f.runOld()
    assert.equal(f.install({ KILL_AT: at }).signal, 'SIGKILL')
    const slot = path.join(f.backups, '.pending', appName)
    assert.equal(fs.readFileSync(path.join(f.target, 'label'), 'utf8'), published ? 'new' : 'old')
    assert.equal(fs.statSync(published ? slot : f.target).ino, old)
    const result = f.install()
    assert.equal(result.status, 0, result.stderr)
    assert.ok(f.calls().includes('open-old'))
    assert.equal(f.calls().at(-1), 'open-new')
    assert.equal(f.runningId(), f.newId)
    const entries = fs.readdirSync(f.backups)
    assert.equal(entries.length, 1)
    assert.equal(fs.statSync(path.join(f.backups, entries[0], appName)).ino, old)
    assert.equal(fs.readFileSync(path.join(f.target, 'label'), 'utf8'), 'new')
  })
}

test('能从旧安装脚本遗留的暂存目录和时间戳备份恢复正式路径', macOnly, t => {
  const f = installation(t)
  const legacy = path.join(f.apps, '.agent-monitor-install')
  f.bundle(path.join(legacy, appName), 'incomplete')
  const saved = path.join(f.backups, '20261201-090000', appName)
  f.bundle(saved, 'old')
  const old = fs.statSync(saved).ino
  const result = f.install({}, path.join(f.apps, '已移走的成品.app'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /找不到成品/)
  assert.equal(fs.statSync(f.target).ino, old)
  assert.deepEqual(f.calls(), ['open-old'])
  assert.equal(fs.existsSync(legacy), false)
})

test('带版本后缀的旧包在首次迁移失败后从原位置重新打开', macOnly, t => {
  const f = installation(t)
  const legacy = path.join(path.dirname(f.source), 'Agent 监控台 v5.5.1.app')
  f.bundle(legacy, 'versioned')
  const ino = fs.statSync(legacy).ino
  const result = f.install({ FAIL_AT: 'open-new', RUNNING: JSON.stringify([legacy]) })
  assert.equal(result.status, 1)
  assert.equal(fs.statSync(legacy).ino, ino)
  assert.equal(fs.existsSync(f.target), false)
  assert.deepEqual(f.calls(), ['quit-versioned', 'open-new', 'quit-new', 'open-versioned'])
})

test('恢复时优先打开已安装旧版，其他可用的旧包不会占用单实例锁', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const extra = path.join(f.apps, '另一个旧包.app')
  f.bundle(extra, 'second')
  const result = f.install({ FAIL_AT: 'open-new', RUNNING: JSON.stringify([extra]) })
  assert.match(result.stderr, /已回退并重新打开旧版/)
  assert.deepEqual(f.calls().filter(action => action.startsWith('open-')), ['open-new', 'open-old'])
  assert.deepEqual(fs.readdirSync(f.backups), [])
})

test('交换前中断时先退出仍占用单实例锁的外部进程，再打开已安装旧版', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const extra = path.join(f.apps, '外部旧包.app')
  f.bundle(extra, 'second')
  f.runOld(extra)
  const running = { RUNNING: JSON.stringify([extra]) }
  assert.equal(f.install({ ...running, KILL_AT: 'quit-old' }).signal, 'SIGKILL')
  const count = f.calls().length
  const result = f.install(running, path.join(f.apps, '缺少的成品.app'))
  assert.match(result.stderr, /找不到成品/)
  assert.deepEqual(f.calls().slice(count), ['quit-old', 'quit-second', 'open-old'])
  assert.deepEqual(fs.readdirSync(f.backups), [])
})

test('交换前已安装旧包被移走时，跳过不存在的正式目录', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  assert.equal(f.install({ KILL_AT: 'quit-old' }).signal, 'SIGKILL')
  fs.renameSync(f.target, path.join(f.apps, '移走的旧版.app'))
  const result = f.install({}, path.join(f.apps, '缺少的成品.app'))
  assert.match(result.stderr, /找不到成品/)
  assert.equal(f.calls().some(action => action.startsWith('open-')), false)
  assert.deepEqual(fs.readdirSync(f.backups), [])
})

test('交换后新版目录被移走，仍可从暂存目录恢复原包并在中断后清理', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const ino = fs.statSync(f.target).ino
  assert.equal(f.install({ KILL_AT: 'open-new' }).signal, 'SIGKILL')
  fs.renameSync(f.target, path.join(f.apps, '移走的新版.app'))
  assert.equal(f.install({ KILL_AT: 'open-old' }).signal, 'SIGKILL')
  assert.equal(fs.statSync(f.target).ino, ino)
  const result = f.install({}, path.join(f.apps, '缺少的成品.app'))
  assert.match(result.stderr, /找不到成品/)
  assert.equal(f.calls().at(-1), 'open-old')
  assert.deepEqual(fs.readdirSync(f.backups), [])
})

for (const keep of [true, false]) {
  test('外部旧包移走后重试' + (keep ? '只打开第一个仍在的目录' : '跳过打开并清理记录'), macOnly, t => {
    const f = installation(t)
    const previous = ['A', 'B', 'C'].map(name => path.join(f.apps, name + '.app'))
    previous.forEach((location, i) => f.bundle(location, String(i)))
    // 正式路径已经从磁盘删除，旧进程仍持有这条路径。
    f.runOld()
    const running = [f.target, f.source, ...previous]
    assert.equal(f.install({ KILL_AT: 'open-new', RUNNING: JSON.stringify(running) }).signal, 'SIGKILL')
    const pending = path.join(f.backups, '.pending')
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pending, 'transaction.json'))).previous, previous)
    assert.ok(f.calls().includes('quit-已移走'))
    assert.ok(f.calls().includes('quit-new'))
    for (const dir of keep ? previous.slice(0, 1) : previous) fs.rmSync(dir, { recursive: true })
    const count = f.calls().length
    const result = f.install({}, path.join(f.apps, '缺少的成品.app'))
    assert.equal(result.status, 1)
    assert.match(result.stderr, /找不到成品/)
    assert.deepEqual(f.calls().slice(count).filter(action => action.startsWith('open-')), keep ? ['open-1'] : [])
    assert.equal(fs.existsSync(pending), false)
    assert.equal(fs.existsSync(f.target), false)
  })
}

test('回滚在重新打开旧版时中断，再次恢复不会把失败的新版换回正式路径', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const ino = fs.statSync(f.target).ino
  assert.equal(f.install({ FAIL_AT: 'open-new', KILL_AT: 'open-old' }).signal, 'SIGKILL')
  assert.equal(fs.statSync(f.target).ino, ino)
  const result = f.install({}, path.join(f.apps, '缺少的成品.app'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /找不到成品/)
  assert.equal(fs.statSync(f.target).ino, ino)
  assert.equal(f.calls().at(-1), 'open-old')
  assert.deepEqual(fs.readdirSync(f.backups), [])
})

test('新版拒绝退出时恢复文件并保留记录，重试按路径退出仍在运行的新版后再打开旧版', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const ino = fs.statSync(f.target).ino
  const result = f.install({ FAIL_AT: 'open-new', FAIL_QUIT_NEW: 'yes' })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /已恢复安装前的文件/)
  assert.equal(fs.statSync(f.target).ino, ino)
  assert.equal(f.runningId(), f.newId)
  assert.deepEqual(f.calls(), ['quit-old', 'open-new', 'quit-new'])
  assert.ok(fs.existsSync(path.join(f.backups, '.pending', 'transaction.json')))
  const retry = f.install()
  assert.equal(retry.status, 0, retry.stderr)
  assert.deepEqual(f.calls().slice(3), ['quit-old', 'open-old', 'quit-old', 'open-new'])
  assert.equal(fs.existsSync(path.join(f.backups, '.pending')), false)
})

test('安装成功后只保留最近 3 份带时间戳的旧版备份，其他内容不动', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  for (const name of ['20261201-090000', '20261202-090000-000001', '20261203-090000-000001', '20261204-090000-000001'])
    f.bundle(path.join(f.backups, name, appName), name)
  fs.writeFileSync(path.join(f.backups, '20261201-090000', '恢复备注.txt'), '留着')
  fs.mkdirSync(path.join(f.backups, '20261130-090000'))
  f.bundle(path.join(f.backups, '笔记', appName), 'note')
  // 指向旧备份的链接不算一份备份，也不能让它指向的旧包被误删。
  fs.mkdirSync(path.join(f.backups, '20261205-090000-000001'))
  fs.symlinkSync(path.join(f.backups, '20261204-090000-000001', appName), path.join(f.backups, '20261205-090000-000001', appName))
  const result = f.install()
  assert.equal(result.status, 0, result.stderr)
  const kept = fs.readdirSync(f.backups).filter(name => /^\d{8}-/.test(name)).filter(name => {
    const app = path.join(f.backups, name, appName)
    return fs.existsSync(app) && !fs.lstatSync(app).isSymbolicLink()
  }).sort()
  assert.equal(kept.length, 3)
  assert.deepEqual(kept.slice(0, 2), ['20261203-090000-000001', '20261204-090000-000001'])
  assert.equal(fs.readFileSync(path.join(f.backups, kept[2], appName, 'label'), 'utf8'), 'old')
  assert.deepEqual(fs.readdirSync(path.join(f.backups, '20261201-090000')), ['恢复备注.txt'])
  assert.equal(fs.existsSync(path.join(f.backups, '20261202-090000-000001')), false)
  assert.ok(fs.existsSync(path.join(f.backups, '20261130-090000')))
  assert.ok(fs.existsSync(path.join(f.backups, '笔记', appName)))
})

test('安装失败回滚时不清理旧备份', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  const names = ['20261201-090000', '20261202-090000', '20261203-090000', '20261204-090000']
  for (const name of names) f.bundle(path.join(f.backups, name, appName), name)
  const result = f.install({ FAIL_AT: 'open-new' })
  assert.equal(result.status, 1)
  assert.deepEqual(fs.readdirSync(f.backups).sort(), names)
})

test('时钟回拨时仍保留本次刚生成的备份', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  for (const name of ['20991201-090000-000001', '20991202-090000-000001', '20991203-090000-000001'])
    f.bundle(path.join(f.backups, name, appName), name)
  const result = f.install()
  assert.equal(result.status, 0, result.stderr)
  const kept = fs.readdirSync(f.backups).sort()
  assert.equal(kept.length, 3)
  assert.deepEqual(kept.slice(1), ['20991202-090000-000001', '20991203-090000-000001'])
  assert.equal(fs.readFileSync(path.join(f.backups, kept[0], appName, 'label'), 'utf8'), 'old')
})

test('清理旧备份失败时安装仍报告成功', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'old')
  for (const name of ['20261201-090000', '20261202-090000', '20261203-090000', '20261204-090000'])
    f.bundle(path.join(f.backups, name, appName), name)
  fs.writeFileSync(path.join(f.backups, '20261202-090000', '.DS_Store'), '')
  const locked = path.join(f.backups, '20261201-090000')
  fs.chmodSync(locked, 0o500)
  const result = f.install()
  fs.chmodSync(locked, 0o700)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /未能清理旧备份/)
  assert.match(result.stdout, /已安装并打开/)
  assert.equal(fs.readFileSync(path.join(f.target, 'label'), 'utf8'), 'new')
  // 最旧的一份删不掉，下一份照常清理，访达留下的 .DS_Store 不会留下空文件夹。
  assert.equal(fs.existsSync(path.join(f.backups, '20261202-090000')), false)
  assert.ok(fs.existsSync(path.join(f.backups, '20261203-090000', appName)))
})

test('装回旧版：默认取最近一份备份，只按备份的标准检查，换下来的版本也留着备份', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'new')
  const backup = (name, label) => {
    const app = path.join(f.backups, name, appName)
    f.bundle(app, label)
    fs.mkdirSync(path.join(app, 'Contents/MacOS'))
    fs.copyFileSync(f.executable, path.join(app, 'Contents/MacOS/Monitor'))
    fs.chmodSync(path.join(app, 'Contents/MacOS/Monitor'), 0o755)
    return app
  }
  const older = backup('20261201-090000-000001', '更早')
  backup('20261202-090000-000001', 'old')
  // 旧版的版本号、接口清单和当前源码不同，按新成品检查必然不过。
  script(path.join(f.src, 'smoke-test'), 'test "$1" = --backup && test -f "$2/label"')
  const label = () => fs.readFileSync(path.join(f.target, 'label'), 'utf8')
  const result = f.install({}, '--rollback')
  assert.equal(result.status, 0, result.stderr)
  assert.equal(label(), 'old')
  assert.deepEqual(f.calls(), ['quit-new', 'open-old'])
  const kept = fs.readdirSync(f.backups).sort()
  assert.equal(kept.length, 3)
  assert.equal(fs.readFileSync(path.join(f.backups, kept[2], appName, 'label'), 'utf8'), 'new')
  // 也可以指定装哪一份。
  const picked = f.install({}, older)
  assert.equal(picked.status, 0, picked.stderr)
  assert.equal(label(), '更早')
})

test('装回旧版：旧版打不开时换回原来的版本，没有备份时什么都不动', macOnly, t => {
  const f = installation(t)
  f.bundle(f.target, 'new')
  const none = f.install({}, '--rollback')
  assert.equal(none.status, 1)
  assert.match(none.stderr, /没有可以装回的旧版备份/)
  assert.deepEqual(f.calls(), [])
  const saved = path.join(f.backups, '20261202-090000-000001', appName)
  f.bundle(saved, 'old')
  fs.mkdirSync(path.join(saved, 'Contents/MacOS'))
  fs.copyFileSync(f.executable, path.join(saved, 'Contents/MacOS/Monitor'))
  fs.chmodSync(path.join(saved, 'Contents/MacOS/Monitor'), 0o755)
  script(path.join(f.src, 'smoke-test'), 'test "$1" = --backup && test -f "$2/label"')
  const result = f.install({ FAIL_AT: 'open-old' }, '--rollback')
  assert.equal(result.status, 1)
  assert.match(result.stderr, /旧版启动失败，已换回并重新打开原来的版本/)
  assert.equal(fs.readFileSync(path.join(f.target, 'label'), 'utf8'), 'new')
  assert.ok(fs.existsSync(saved))
})

test('备份只查应用标识和签名，不要求和当前源码的版本一致', macOnly, t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-check-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const app = path.join(dir, appName), plist = path.join(app, 'Contents/Info.plist')
  fs.mkdirSync(path.join(app, 'Contents/MacOS'), { recursive: true })
  fs.copyFileSync('/usr/bin/true', path.join(app, 'Contents/MacOS/Monitor'))
  const write = identifier => fs.writeFileSync(plist, '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Monitor</string>' +
    '<key>CFBundleShortVersionString</key><string>1.0.0</string><key>CFBundleIdentifier</key><string>' + identifier + '</string></dict></plist>')
  const sign = () => assert.equal(spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', app]).status, 0)
  const check = () => spawnSync(path.join(__dirname, '../scripts/smoke-test'), ['--backup', app], { encoding: 'utf8' })
  write('io.github.mrsp-w.agent-monitor')
  sign()
  assert.equal(check().status, 0, check().stderr)
  fs.appendFileSync(plist, ' ')
  assert.notEqual(check().status, 0)
  write('test.other')
  sign()
  const other = check()
  assert.notEqual(other.status, 0)
  assert.match(other.stderr, /应用标识错误/)
})

test('KaTeX 条目同时包含运行时包许可证和内联字体的版权声明', () => {
  const root = path.resolve(__dirname, '..')
  const notices = fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES'), 'utf8')
  const version = require('../package.json').dependencies.katex
  const section = notices.split('包名：katex\n版本：' + version + '\n')[1]?.split('\n包名：')[0]
  assert.ok(section, '请按实际打包的 KaTeX 版本重新生成许可汇总')
  for (const file of ['node_modules/katex/LICENSE', 'licenses/katex@' + version + '/NOTICE']) {
    const original = fs.readFileSync(path.join(root, file), 'utf8')
    assert.ok(original.trim() && section.includes(original), 'KaTeX 条目缺少原文，请重新生成许可汇总：' + file)
  }
})

test('preload 暴露的通道与成品 IPC 清单一致', () => {
  const preload = fs.readFileSync(path.join(__dirname, '../src/main/preload.ts'), 'utf8')
  const { requests, events } = require('./fixtures/monitor-ipc.json')
  const channels = [...preload.matchAll(/'monitor:([a-z-]+)'/g)].map(match => match[1])
  assert.deepEqual(channels.sort(), [...requests, ...events].sort())
})

test('包版本和使用文档中的当前版本及成品路径与 version 一致', () => {
  const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8')
  const version = read('version').trim()
  assert.equal(JSON.parse(read('package.json')).version, version)
  const readme = read('README.zh-CN.md')
  assert.ok(readme.includes('当前版本为 ' + version + '。'))
  // 英文 README 不写具体版本，免得发布时漏改。
  assert.doesNotMatch(read('README.md'), /out\/\d|当前版本|(?:Current|Latest) version/i)
  const products = [...readme.matchAll(/(?:out\/|<另一个 )(\d+\.\d+\.\d+)/g)]
  assert.ok(products.length > 0)
  for (const [, product] of products) assert.equal(product, version)
  assert.ok(read('docs/项目说明.md').includes('当前版本：' + version + '\n'))
  const guide = read('使用说明.md')
  assert.ok(guide.includes('当前版本为 ' + version + '。'))
  assert.ok(guide.includes('工程目录 → out → ' + version + '”'))
  assert.ok(read('.github/ISSUE_TEMPLATE/bug_report.yml').includes('placeholder: "' + version + '"'), '缺陷报告模板里的版本号也要一起改')
})

test('通用发布步骤从 version 定位新成品', () => {
  const doc = fs.readFileSync(path.join(__dirname, '../docs/项目说明.md'), 'utf8')
  const section = doc.split('## 发布一个新版本\n')[1].split('\n## ')[0]
  assert.doesNotMatch(section, /out\/\d+\.\d+\.\d+/)
  assert.ok(section.includes('out/<版本>/'))
  assert.ok(section.includes('pnpm check "out/$(cat version)/Agent 监控台.app"'))
})

test('用户说明明确中段超限后继续分批核对', () => {
  const guide = fs.readFileSync(path.join(__dirname, '../使用说明.md'), 'utf8')
  assert.ok(guide.includes('中段扫描超限时继续分批核对，确认前托盘暂缓提醒'))
  assert.doesNotMatch(guide, /扫描超限[^。]*托盘保持静默/)
})

test('两份详细文档各在同一段说明首次扫描与离场去重，两份 README 保持简洁', () => {
  for (const name of ['README.md', 'README.zh-CN.md']) {
    assert.ok(!fs.readFileSync(path.join(__dirname, '..', name), 'utf8').includes('每个助手首次扫描成功'), name + ' 只放简介，细节写在使用说明')
  }
  for (const name of ['使用说明.md', 'docs/项目说明.md']) {
    const paragraphs = fs.readFileSync(path.join(__dirname, '..', name), 'utf8').split(/\n\s*\n/)
    const startup = paragraphs.filter(paragraph => paragraph.includes('每个助手首次扫描成功'))
    assert.equal(startup.length, 1, name + ' 应只保留一段首次扫描说明')
    assert.match(startup[0], /来源正常.*连续离开清单超过 24 小时.*清除.*去重记录/u)
    assert.match(startup[0], /来源读取失败会中断离场计时/u)
  }
})

test('中英文 README 互相链接、写清放行步骤，相对链接都指向存在的文件', () => {
  const root = path.join(__dirname, '..')
  const read = name => fs.readFileSync(path.join(root, name), 'utf8')
  const en = read('README.md'); const zh = read('README.zh-CN.md')
  assert.ok(en.includes('(README.zh-CN.md)') && zh.includes('(README.md)'))
  assert.ok(en.includes('Privacy & Security') && en.includes('Open Anyway') && zh.includes('隐私与安全性') && zh.includes('仍要打开'))
  assert.ok(en.includes('macOS 13') && zh.includes('macOS 13'))
  assert.ok(en.includes('(docs/adding-an-agent.md)') && zh.includes('(docs/接入新助手.md)'))
  for (const name of ['README.md', 'README.zh-CN.md', 'SECURITY.md', 'docs/adding-an-agent.md', 'docs/接入新助手.md']) {
    for (const [, target] of read(name).matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
      if (/^[a-z]+:/.test(target)) continue
      assert.ok(fs.existsSync(path.join(root, path.dirname(name), decodeURIComponent(target))), name + ' 链接不存在：' + target)
    }
  }
})

test('公开仓库的提交只能署 GitHub 隐私邮箱，报错不露出邮箱', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const git = (env, ...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', ...env } })
  const who = (name, email, committer = email) => ({ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: committer })
  const ok = '1+someone@users.noreply.github.com', leak = 'real.person@example.com'
  git({}, 'init', '-q')
  git(who('a', ok), 'commit', '-q', '--allow-empty', '-m', '隐私')
  git(who('a', ok, 'noreply@github.com'), 'commit', '-q', '--allow-empty', '-m', '网页合并的提交者')
  const check = () => spawnSync('bash', [path.join(__dirname, '../scripts/check-identity.sh'), 'HEAD'], { cwd: dir, encoding: 'utf8' })
  assert.equal(check().status, 0, check().stderr)
  git(who('Real Person', leak, ok), 'commit', '-q', '--allow-empty', '-m', '作者露邮箱')
  let result = check()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /作者邮箱不是 GitHub 隐私邮箱/)
  assert.match(result.stderr, /怎么改/)
  assert.doesNotMatch(result.stderr, /real\.person|Real Person/)
  git({}, 'reset', '-q', '--hard', 'HEAD~1')
  git(who('a', ok, leak), 'commit', '-q', '--allow-empty', '-m', '提交者露邮箱')
  result = check()
  assert.equal(result.status, 1)
  assert.match(result.stderr, /提交者邮箱不是 GitHub 隐私邮箱/)
})

test('读不到提交范围时署名检查不算通过，范围里没有提交时通过', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'identity-range-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const email = '1+someone@users.noreply.github.com'
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: email }
  spawnSync('git', ['init', '-q'], { cwd: dir, env })
  spawnSync('git', ['commit', '-q', '--allow-empty', '-m', '隐私'], { cwd: dir, env })
  const check = range => spawnSync('bash', [path.join(__dirname, '../scripts/check-identity.sh'), range], { cwd: dir, encoding: 'utf8' })
  const missing = check('origin/main..HEAD')
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /读不到提交范围/)
  const empty = check('HEAD..HEAD')
  assert.equal(empty.status, 0, empty.stderr)
})

test('推到公开仓库前和主分支更新后都检查署名', () => {
  const workflows = path.join(__dirname, '../.github/workflows')
  assert.match(fs.readFileSync(path.join(workflows, 'check.yml'), 'utf8'), /check-identity\.sh "origin\/\$BASE_REF\.\.\$HEAD_SHA"/)
  const identity = fs.readFileSync(path.join(workflows, 'identity.yml'), 'utf8')
  assert.match(identity, /branches: \[main\]/)
  assert.match(identity, /check-identity\.sh --all/)
})
