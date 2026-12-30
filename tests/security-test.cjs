// Exercise the bundled IPC handlers against a synthetic home and an in-process Electron window.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { EventEmitter } = require('node:events')
const { randomUUID } = require('node:crypto')
const { Readable } = require('node:stream')
// monitor:read 交付原始字节：必须是 Uint8Array，长度与 bytes 一致。
const utf8 = slice => { assert.ok(slice.data instanceof Uint8Array); assert.equal(slice.data.length, slice.bytes); return Buffer.from(slice.data).toString() }
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const vm = require('node:vm')
const test = require('node:test')

if (process.argv.length !== 2) {
  console.error('此测试由 build.sh 运行。请用 check.sh 检查外部成品。')
  process.exit(2)
}
const bundled = path.join(__dirname, 'main.cjs')

test('成品只接受监控主窗口的调用，默认关闭解读并拦截窗口联网', async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-monitor-security-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const handlers = new Map()
  let loaded = Promise.withResolvers()
  let window
  let filter
  class FakeWindow {
    constructor(options) {
      assert.equal(options.webPreferences.contextIsolation, true)
      assert.equal(options.webPreferences.nodeIntegration, false)
      assert.equal(options.webPreferences.sandbox, true)
      assert.equal(options.webPreferences.backgroundThrottling, undefined)
      window = this
      this.webContents = { mainFrame: { url: '' }, setWindowOpenHandler() {}, on() {}, send() {} }
    }
    on(name, listener) { if (name === 'closed') t.after(listener) }
    once() {}
    async loadFile(file) {
      this.webContents.mainFrame.url = pathToFileURL(file).href
      loaded.resolve()
    }
    isDestroyed() { return false }
    isVisible() { return false }
  }
  const opened = [], switches = []
  const extraHome = path.join(root, 'custom-codex-home')
  const electron = {
    dialog: { showOpenDialog: async () => ({ canceled: false, filePaths: [extraHome] }) },
    // 没人让它去看网站时，一次都不许问。
    net: { isOnline: () => true, request: () => forbidden('巡检') },
    shell: { async openExternal(href) { if (href.endsWith('/fail')) throw new Error('unavailable'); opened.push(href) } },
    app: { getApplicationInfoForProtocol: async () => ({ path: path.join(root, 'Installed Harness.app') }),
      commandLine: { appendSwitch: (...given) => switches.push(given) }, relaunch() {},
      setName() {}, setPath() {}, getPath: () => root, getVersion: () => require('./package.json').version, requestSingleInstanceLock: () => true,
      getLoginItemSettings: () => ({ openAtLogin: false, wasOpenedAtLogin: false, status: 'not-registered' }), setLoginItemSettings() {},
      on(name, listener) { if (name === 'before-quit' || name === 'quit') t.after(listener) }, whenReady: () => Promise.resolve(), quit() {} },
    BrowserWindow: FakeWindow, Notification: { isSupported: () => false },
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleState: () => 'active' }),
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    session: { defaultSession: { webRequest: { onBeforeRequest(handler) { filter = handler } } } },
  }
  const environment = { COMPANY_GATEWAY: 'https://shell.test/v1', DSH_HOME: path.join(root, '.dsh') }
  const network = []
  function forbidden(api) {
    network.push(api)
    throw new Error('离线主进程调用了网络接口')
  }
  // 在成品边界检查真实的鉴权头和 IPC 投影。所有响应在内存中生成。
  const owner = randomUUID()
  const origin = 'http://127.0.0.1:49317'
  const second = 'http://127.0.0.1:49318'
  const posts = []
  let disconnect
  let open = true
  let recentCards = []
  let cardText = owner
  let createdAt = '2026-12-01T00:00:00Z'
  function request(url, options, respond) {
    const target = new URL(url)
    if (![origin, second].includes(target.origin) || options.headers.authorization !== 'Bearer ' + owner || options.agent !== false) {
      return forbidden('未授权的 HTTP 请求')
    }
    const outgoing = new EventEmitter()
    outgoing.end = payload => {
      let data
      if (options.method === 'GET' && target.pathname === '/v1/state') {
        data = { recentCards, cards: open ? [{ createdAt, version: 1, state: 'open', id: 7, kind: 'ask', title: '请选择', text: cardText, options: ['甲', '乙'] }] : [] }
      } else if (options.method === 'POST' && target.pathname === '/v1/cards/7/answer') {
        if (disconnect === 'before') {
          outgoing.emit('error', new Error('模拟建立连接失败'))
          outgoing.emit('close')
          return
        }
        posts.push(JSON.parse(payload))
        data = { changed: open }
        open = false
        const { choice, text } = posts.at(-1)
        recentCards = [{ id: 7, createdAt, version: 2, state: 'decided', kind: 'ask', title: '请选择', text: cardText,
          options: ['甲', '乙'], choice: choice ?? null, answer: text ?? null, by: '本人' }]
        if (disconnect === 'after') {
          outgoing.emit('finish')
          outgoing.emit('error', new Error('模拟已保存回答后断线'))
          outgoing.emit('close')
          return
        }
      } else return forbidden('未授权的 HTTP 路径')
      const response = Readable.from([Buffer.from(JSON.stringify(data))])
      response.statusCode = 200
      response.once('end', () => outgoing.emit('close'))
      respond(response)
    }
    return outgoing
  }
  let beforeRename
  function load(id) {
    if (id === 'node:fs/promises') return { ...fs.promises, realpath: candidate =>
      fs.promises.realpath(/^\/(?:opt\/homebrew\/bin|usr\/local\/bin|Applications)\//u.test(candidate) ? path.join(root, '系统', candidate) : candidate), rename: async (from, to) => {
      beforeRename?.(to)
      return fs.promises.rename(from, to)
    } }
    if (id === 'node:http') return { request }
    // 立项调研可以加载这一个函数。没人确认提问时，连本机助手也不许碰。
    if (id === 'node:net') return { createConnection: () => forbidden('node:net.createConnection') }
    if (/^(?:node:)?(?:https?|https?2|net|tls|dns(?:\/promises)?|dgram)$/.test(id) || id === 'undici') return forbidden(id)
    if (id === 'node:child_process') return { ...require(id), execFile(executable, args, options, callback) {
      if (executable === '/bin/cp') {
        assert.equal(args[0], '-cRp')
        for (const file of args.slice(1)) assert.ok(file.startsWith(root + path.sep))
        fs.cp(args[1], args[2], { recursive: true }, options)
        return
      }
      assert.equal(executable, '/usr/bin/sandbox-exec')
      assert.deepEqual(Array.from(args.slice(0, 2)), ['-p', '(version 1)(allow default)(deny network*)'])
      assert.equal(args[3], '-ilc')
      const fields = ['DEEPSEEK_BASE_URL', 'http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY', 'PATH']
      const marker = "printf '\\0AGENT_MONITOR_ENV\\0'"
      assert.equal(args[4], [marker, ...fields.map(key => `/usr/bin/printenv ${key}; printf '\\0'`), marker].join('; '))
      assert.equal(options.env.DISABLE_AUTO_UPDATE, 'true')
      assert.equal(options.env.ZSH_TMUX_AUTOSTARTED, 'true')
      assert.equal(options.env.ZSH_TMUX_AUTOSTART, 'false')
      callback(null, '\0AGENT_MONITOR_ENV\0' + (options.env.COMPANY_GATEWAY || '') + '\0'.repeat(fields.length) + '\0AGENT_MONITOR_ENV\0')
      return { stdin: { end() {} } }
    } }
    if (id === path.join(__dirname, 'model-resolver.cjs')) {
      const mod = { exports: {} }
      vm.runInNewContext(fs.readFileSync(id, 'utf8'), { ...globals, module: mod, exports: mod.exports })
      return mod.exports
    }
    if (id === 'electron') return electron
    if (id === 'node:os') return { ...os, homedir: () => root, userInfo: () => ({ username: 'fixture', shell: '/bin/zsh' }) }
    return require(id)
  }
  const hostConsoleError = console.error
  const baseGlobals = {
    require: load, __dirname: path.dirname(bundled),
    Headers, URL, URLSearchParams, crypto: globalThis.crypto, TextEncoder, TextDecoder, AbortController, structuredClone, Buffer, setTimeout, clearTimeout, setInterval, clearInterval,
    fetch: () => forbidden('fetch'), WebSocket: class { constructor() { forbidden('WebSocket') } },
  }
  const createSandbox = () => ({
    ...baseGlobals,
    module: { exports: {} },
    exports: {},
    process: Object.assign(new EventEmitter(), {
      argv: [], env: environment, pid: process.pid, platform: process.platform,
      getuid: process.getuid, cwd: () => root, versions: process.versions, emitWarning() {},
    }),
    console: Object.assign(Object.create(console), { error: console.error.bind(console) }),
  })
  const globals = createSandbox()
  const extraDay = path.join(extraHome, 'sessions/2026/12/06')
  fs.mkdirSync(extraDay, { recursive: true })
  const extra = path.join(extraDay, 'rollout-worker.jsonl')
  fs.writeFileSync(extra, 'worker log')
  vm.runInNewContext(fs.readFileSync(bundled, 'utf8'), globals)
  await loaded.promise
  assert.equal(console.error, hostConsoleError)
  assert.equal(globals.process.listenerCount('uncaughtExceptionMonitor'), 1)
  const date = new Date()
  const dir = path.join(root, '.codex', 'sessions', String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0'))
  fs.mkdirSync(dir, { recursive: true })
  const transcript = path.join(dir, 'rollout-fixture.jsonl')
  const line = '{"type":"synthetic"}\n'
  fs.writeFileSync(transcript, line)
  const secret = path.join(root, 'outside.txt')
  fs.writeFileSync(secret, 'must remain inaccessible')

  const valid = { sender: window.webContents, senderFrame: window.webContents.mainFrame }
  assert.equal(handlers.size, require('./monitor-ipc.json').requests.length)
  assert.equal(require('./monitor-ipc.json').events.length, 12)
  // 不关这两样，被巡检的网站能让监控台去访问别的地址，拦请求那里还看不到。
  assert.deepEqual(switches, [['disable-features', 'Reporting,NetworkErrorLogging'], ['disable-quic']])
  const listen = handlers.get('monitor:listen')
  for (const action of ['start', 'stop']) {
    assert.equal(await listen({ ...valid, sender: {} }, action), 'failed')
    assert.equal(await listen({ ...valid, senderFrame: {} }, action), 'failed')
    assert.equal(await listen(valid, action, 'extra'), 'failed')
  }
  assert.equal(await listen(valid, 'unknown'), 'failed')
  assert.equal((await handlers.get('monitor:explain')(valid, {})).reason, 'off')
  assert.deepEqual([...handlers.keys()].sort(), require('./monitor-ipc.json').requests.map(name => 'monitor:' + name))
  assert.equal((await handlers.get('monitor:autoloop')(valid)).running, false)
  assert.equal((await handlers.get('monitor:autoloop-answer')(valid, 1, 0, undefined, 'previous', 1, '0'.repeat(64))).reason, 'offline')
  assert.equal((await handlers.get('monitor:chat-state')(valid)).agents.length, 2)
  assert.equal((await handlers.get('monitor:chat-send')(valid, {})).error, 'invalid')
  const dispatch = handlers.get('monitor:dispatch')
  assert.equal(await dispatch(valid, 'committee-read'), null)
  assert.equal(await dispatch(valid, 'committee-read', 'extra'), null)
  assert.equal(await dispatch(valid, 'committee-begin', '想法', ['../escape']), null)
  assert.equal(await dispatch(valid, 'committee-attach', { path: '../escape' }), 'failed')
  assert.equal(await dispatch(valid, 'committee-meet', randomUUID(), {}, { question: '产品', deep: true }, 'extra'), false)
  assert.equal(await dispatch(valid, 'committee-drop', '../escape'), false)
  assert.equal(await dispatch(valid, 'committee-set-bot', '../escape', 'review', 'remove'), false)
  assert.equal(await dispatch(valid, 'committee-set-bot', randomUUID(), 'review', 'add', 'extra'), false)
  assert.equal(await dispatch(valid, 'committee-set-project-bot', randomUUID(), 'review', 'add', 'extra'), 'failed')
  assert.equal(await dispatch(valid, 'committee-check-name', '../escape', '编号'), 'taken')
  assert.equal(await dispatch(valid, 'committee-approve', 'id', '项目'), false)
  assert.equal(await dispatch(valid, 'committee-approve', 'id', '项目', '/项目', 'auto'), false)
  assert.equal(await dispatch(valid, 'committee-try-first', '../escape', 'start'), false)
  assert.equal(await dispatch(valid, 'committee-try-first', randomUUID(), 'start', 'extra'), false)
  assert.equal(await dispatch(valid, 'committee-resume', 'id', 'back'), false)
  assert.equal(await dispatch(valid, 'committee-resume', 'id'), false)
  assert.equal(await dispatch(valid, 'groups'), null)
  for (const action of ['room-list', 'room-create', 'room-remove', 'room-send', 'room-open-file']) assert.equal(await dispatch(valid, action), null)
  assert.equal(await dispatch(valid, 'committee-lookup', randomUUID(), null, '多余'), false)
  assert.equal(await dispatch(valid, 'committee-handoff', randomUUID(), 'claude://code/new'), 'failed')
  assert.equal(await dispatch(valid, 'committee-open-folder', randomUUID(), root), false)
  assert.equal(await handlers.get('monitor:open-external')(valid, 'claude://code/new'), false)
  const plain = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))
  for (const action of require('./monitor-ipc.json').projectActions) {
    const refused = plain(await dispatch(valid, action, 'dir:/nowhere', {}, {}, {}, {}, {}, {}, {}))
    assert.ok([null, false, undefined].includes(refused) || Array.isArray(refused) || refused.state !== 'ok', action)
  }
  assert.equal(await dispatch({ ...valid, sender: {} }, 'daily-need'), null)
  assert.equal(await dispatch(valid, 'daily-need', 'extra'), null)
  assert.equal(await dispatch(valid, 'daily-read', 'extra'), null)
  assert.equal(await dispatch(valid, 'daily-agree', 'not-hex', {}), null)
  assert.equal(await dispatch(valid, 'daily-agree', '53d9', {}, 'extra'), null)
  assert.equal(await dispatch(valid, 'daily-arrange', 'claude', { mode: 'off', until: null, reset: false }), null)
  assert.equal(await dispatch(valid, 'daily-arrange', 'codex', { mode: 'main', until: null, reset: false }, 'extra'), null)
  const external = handlers.get('monitor:open-external')
  for (const href of ['http://example.test/', 'https://example.test/']) assert.equal(await external(valid, href), true)
  for (const href of ['file:///fixture', 'javascript:void(0)', 'custom:sample', 'claude://code/continue?session=local_fake', 'codex://threads/fake', 'invalid', null, 'https://example.test/fail']) {
    assert.equal(await external(valid, href), false)
  }
  const explainKey = handlers.get('monitor:explain-key')
  assert.equal((await explainKey(valid, 'select', 'own')).status.source, 'own')
  const savedKey = randomUUID() + '-Z9Q8'
  const savedState = await explainKey(valid, 'save', savedKey)
  assert.equal(savedState.status.readable, true)
  assert.ok(!JSON.stringify(savedState).includes(savedKey.slice(-4)))
  assert.equal((await explainKey(valid, 'save', {})).reason, 'keySettings')
  assert.equal((await explainKey(valid, 'delete')).status.ownSaved, false)
  const settings = handlers.get('monitor:settings')
  assert.equal((await settings(valid)).version, require('./package.json').version)
  assert.deepEqual(Array.from((await settings(valid, 'approval', false)).disabled), ['approval'])
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'monitor-settings.json'), 'utf8')), ['approval'])
  assert.deepEqual(Array.from((await settings(valid, 'addCodexHome')).extraCodexHomes), [extraHome])
  const listing = await handlers.get('monitor:files')(valid)
  const files = listing.files
  assert.equal(files.length, 2)
  assert.equal(listing.health.codex, 'ok')
  assert.ok(files.some(file => file.path === extra))
  assert.equal(utf8(await handlers.get('monitor:read')(valid, extra, 0, 100)), 'worker log')
  fs.renameSync(extra, extra + '.saved')
  fs.symlinkSync(extra + '.saved', extra)
  assert.equal(await handlers.get('monitor:read')(valid, extra, 0, 100), null)
  assert.equal(files[0].path, transcript)
  assert.equal(files[0].product, 'codex')
  assert.equal(files[0].size, Buffer.byteLength(line))
  assert.match(files[0].identity, /\S/)
  assert.match(files[0].stamp, /\S/)
  assert.equal(utf8(await handlers.get('monitor:read')(valid, transcript, 0, 100)), line)
  assert.equal(await handlers.get('monitor:read')(valid, secret, 0, 100), null)
  for (const invalid of [{ ...valid, sender: {} }, { ...valid, senderFrame: { url: valid.senderFrame.url } }]) {
    assert.equal(await external(invalid, 'https://example.test/forged'), false)
    assert.equal((await handlers.get('monitor:open-session')(invalid, 'codex:' + transcript)).reason, 'invalid')
    assert.equal((await handlers.get('monitor:explain')(invalid, {})).reason, 'invalid')
    assert.equal((await explainKey(invalid, 'save', savedKey)).reason, 'keySettings')
    assert.equal(await handlers.get('monitor:installations')(invalid), null)
    assert.equal(handlers.get('monitor:chat-state')(invalid), null)
    assert.equal((await handlers.get('monitor:chat-send')(invalid, {})).error, 'invalid')
    assert.equal(handlers.get('monitor:autoloop')(invalid), null)
    assert.equal((await handlers.get('monitor:autoloop-answer')(invalid, 1, 0)).reason, 'unavailable')
    await assert.rejects(async () => handlers.get('monitor:settings')(invalid, 'keepInTray', false), /Unauthorized/)
    const refused = await handlers.get('monitor:files')(invalid)
    assert.equal(refused.files.length, 0)
    assert.equal(refused.health, null)
    assert.equal(await handlers.get('monitor:read')(invalid, transcript, 0, 100), null)
    assert.equal(await handlers.get('monitor:usage')(invalid), null)
    assert.equal(await handlers.get('monitor:usage-alerts')(invalid, []), false)
    assert.equal(await dispatch(invalid, 'committee-read'), null)
    assert.equal(await dispatch(invalid, 'committee-drop', 'id'), false)
    assert.equal(await dispatch(invalid, 'committee-set-bot', randomUUID(), 'review', 'add'), false)
    assert.equal(await dispatch(invalid, 'committee-set-project-bot', randomUUID(), 'review', 'add'), 'failed')
    assert.equal(await dispatch(invalid, 'committee-attach', { name: '文件', bytes: Buffer.of(1) }), 'failed')
    assert.equal(await dispatch(invalid, 'committee-handoff', randomUUID()), 'failed')
    assert.equal(await dispatch(invalid, 'committee-open-folder', randomUUID()), false)
    for (const name of ['read', 'save', 'key']) {
      const result = await handlers.get('monitor:model-' + name)(invalid, {})
      assert.equal(result.ok, false)
      assert.equal(result.error, 'unavailable')
    }
  }
  assert.deepEqual(opened, ['http://example.test/', 'https://example.test/'])
  const configDir = path.join(root, '.agent-autoloop')
  fs.mkdirSync(configDir)
  const configPath = path.join(configDir, 'config.json')
  const answer = handlers.get('monitor:autoloop-answer')
  fs.writeFileSync(configPath, JSON.stringify({ url: 'http://example.invalid', owner }))
  assert.equal((await answer(valid, 7, 0, undefined, 'previous', 1, '0'.repeat(64))).reason, 'offline')
  assert.deepEqual(network, [])
  fs.writeFileSync(configPath, JSON.stringify({ url: origin, owner }))
  const snapshot = await handlers.get('monitor:autoloop')(valid, true)
  assert.equal((await answer(valid, 7, 2, undefined, snapshot.serviceId, 1, snapshot.cards[0].digest)).reason, 'invalid')
  assert.equal((await answer(valid, 7, 0, undefined, 'other', 1, snapshot.cards[0].digest)).reason, 'stale')
  assert.equal((await answer(valid, 7, 0, undefined, snapshot.serviceId, 2, snapshot.cards[0].digest)).reason, 'stale')
  fs.writeFileSync(configPath, JSON.stringify({ url: second, owner }))
  const replacement = await handlers.get('monitor:autoloop')(valid, true)
  assert.notEqual(replacement.serviceId, snapshot.serviceId)
  assert.equal((await answer(valid, 7, 0, undefined, snapshot.serviceId, 1, snapshot.cards[0].digest)).reason, 'stale')
  createdAt = '2026-12-02T00:00:00Z'
  assert.equal((await answer(valid, 7, 0, undefined, replacement.serviceId, 1, replacement.cards[0].digest)).reason, 'stale')
  createdAt = undefined
  const undated = await handlers.get('monitor:autoloop')(valid, true)
  cardText = '同号不同正文'
  assert.equal((await answer(valid, 7, 0, undefined, undated.serviceId, 1, undated.cards[0].digest)).reason, 'stale')
  const recreated = handlers.get('monitor:autoloop')(valid)
  assert.deepEqual(posts, [])
  assert.equal(JSON.stringify(snapshot).includes(owner), false)
  assert.equal(snapshot.cards[0].text, '***')
  assert.equal((await answer(valid, 7, 0, '继续', recreated.serviceId, 1, recreated.cards[0].digest)).ok, true)
  assert.deepEqual(posts, [{ choice: 0, text: '继续' }])
  assert.equal((await answer(valid, 7, 0, undefined, recreated.serviceId, 1, recreated.cards[0].digest)).reason, 'stale')
  open = true
  disconnect = 'before'
  assert.equal((await answer(valid, 7, 0, undefined, recreated.serviceId, 1, recreated.cards[0].digest)).reason, 'network')
  assert.equal(posts.length, 1)
  disconnect = 'after'
  const uncertain = await answer(valid, 7, 0, undefined, recreated.serviceId, 1, recreated.cards[0].digest)
  assert.equal(uncertain.reason, 'unknown')
  const verified = await handlers.get('monitor:autoloop')(valid, true)
  assert.equal(verified.serviceId, recreated.serviceId)
  assert.equal(verified.cards.length, 0)
  assert.deepEqual(JSON.parse(JSON.stringify(verified.recentCards)), [{ id: 7, version: 2, digest: recreated.cards[0].digest,
    choice: 0, answer: null, byOwner: true, acknowledged: false }])
  recentCards[0].answer = owner
  const redacted = await handlers.get('monitor:autoloop')(valid, true)
  assert.equal(redacted.recentCards?.length ?? 0, 0)
  assert.equal(JSON.stringify(redacted).includes(owner), false)
  fs.renameSync(transcript, transcript + '.old')
  fs.writeFileSync(transcript, '{"replaced":true}\n')
  assert.equal(await handlers.get('monitor:read')(valid, transcript, 0, 100), null)
  for (const protocol of ['http', 'https', 'ws', 'wss']) {
    for (const host of ['example.invalid', 'localhost', '127.0.0.1', '[::1]']) {
      let result
      filter({ url: protocol + '://' + host + '/' }, value => { result = value })
      assert.equal(result.cancel, true)
    }
  }
  let localRequest
  filter({ url: valid.senderFrame.url }, value => { localRequest = value })
  assert.equal(localRequest.cancel, false)
  assert.equal(handlers.has('monitor:readText'), false)
  assert.equal(handlers.has('monitor:open-harness'), false)
  await require('./model-settings.test.cjs')(t, path.join(root, '.dsh'), async (op, request) => {
    const result = await handlers.get('monitor:model-' + op)({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, request)
    assert.doesNotMatch(JSON.stringify(result), /secret-fixture/)
    return JSON.parse(JSON.stringify(result))
  }, environment, observer => { beforeRename = observer }, async () => {
    loaded = Promise.withResolvers()
    const reloaded = createSandbox()
    vm.runInNewContext(fs.readFileSync(bundled, 'utf8'), reloaded)
    await loaded.promise
    assert.equal(console.error, hostConsoleError)
    assert.equal(reloaded.process.listenerCount('uncaughtExceptionMonitor'), 1)
    const call = handlers.get('monitor:dispatch')
    assert.equal(await call({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, 'room-list'), null)
  })
  assert.deepEqual(network, [])
})

// 退出后留着的计时器会让打包一直卡在这里不结束。
test('退出后不留会挡住进程结束的计时器', async () => {
  await new Promise(resolve => setImmediate(resolve))
  const left = process.getActiveResourcesInfo().filter(name => name === 'Timeout')
  assert.deepEqual(left, [], '退出（before-quit）后还有计时器没停：在 main.ts 的 before-quit 里停掉它；主进程计时器不要用 unref，见 autoloop.ts 的注释')
})
