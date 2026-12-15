// Model operations exercised through the packaged main process and its authorized window.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

module.exports = async function modelCases(t, home, call, environment, onRename, restart) {
  const profile = path.join(home, 'profiles', 'desktop')
  const patch = path.join(profile, 'cordis.patch.yml')
  const credentials = path.join(home, '.credentials.yaml')
  const higher = path.join(home, 'cordis.patch.yml')
  const other = '      other:\n        api: anthropic-messages\n        baseURL: https://other.test\n        models: [{ id: other-model }] # keep model\n'
  const patchText = '# my profile\n- id: unrelated\n  config:\n    path: !!js someExpression() # keep expression\n- id: llm-pi-ai\n  config:\n    providers:\n' + other
  const records = 'records:\n  app/example:\n    kind: grant\n    payload: secret-fixture-grant\n'
  const initialKeys = 'version: 1\nrefs:\n  OTHER_KEY: secret-fixture-other # keep ref\n' + records
  const custom = { kind: 'add', route: 'studio', api: 'openai-completions', baseURL: 'https://studio.test/v1', models: ['alpha', 'beta'] }
  const official = { kind: 'official', baseURL: '', maxTokens: null }
  const manifests = JSON.parse(fs.readFileSync('tests/fixtures/manifests.json', 'utf8'))
  function installManifest(dir, name) {
    const dest = path.join(dir, 'node_modules', name)
    fs.mkdirSync(dest, { recursive: true })
    fs.writeFileSync(path.join(dest, 'package.json'), JSON.stringify(manifests[name]))
  }
  function installBundles(dir) {
    for (const id of ['base', 'web-app']) {
      const source = path.resolve('data/bundles', id)
      const dest = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh-' + id)
      fs.mkdirSync(dest, { recursive: true })
      const manifest = manifests['@deepseek-ai/dsh-' + id]
      installManifest(dir, manifest.name)
      for (const name of Object.keys(manifest.dependencies ?? {})) {
        if (Object.hasOwn(manifests, name)) installManifest(dir, name)
      }
      for (const file of [manifest.dsh.bundle.patch].flat()) {
        fs.mkdirSync(path.dirname(path.join(dest, file)), { recursive: true })
        fs.copyFileSync(path.join(source, file), path.join(dest, file))
      }
    }
  }
  function reset() {
    fs.rmSync(home, { recursive: true, force: true })
    fs.mkdirSync(profile, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }))
    installBundles(profile)
    fs.writeFileSync(patch, patchText)
    fs.writeFileSync(credentials, initialKeys, { mode: 0o600 })
  }
  const read = async () => {
    const r = await call('read')
    assert.equal(r.ok, true, JSON.stringify(r))
    return r.data
  }
  const save = async (change, key = 'keep', version, value = 'secret-fixture-draft') => call('save', {
    change, key, version: version ?? (await read()).version, ...['set', 'separate'].includes(key) ? { value } : {},
  })
  async function commit(change, key = 'keep', value = null) {
    const r = await save(change, key, undefined, value)
    assert.equal(r.ok, true, JSON.stringify(r))
    if (r.data.ticket) assert.deepEqual(await call('key', { ticket: r.data.ticket }), { ok: true, data: null })
  }
  await t.test('编辑提供方、密钥和默认模型时保留相邻配置与凭据', async () => {
    reset()
    const initial = await read()
    assert.equal(initial.profile, profile)
    assert.equal(initial.defaults.provider, 'deepseek-official')
    assert.equal(initial.official.source, 'none')
    await commit(custom, 'set', 'secret-fixture-studio')
    const added = await read()
    assert.equal(added.providers.find(p => p.route === 'studio').source, 'saved')
    const text = fs.readFileSync(patch, 'utf8')
    for (const part of ['# my profile', '!!js someExpression() # keep expression', other]) assert.ok(text.includes(part), part)
    assert.ok(fs.readFileSync(credentials, 'utf8').includes(records))
    assert.ok(fs.readFileSync(credentials, 'utf8').includes('OTHER_KEY: secret-fixture-other # keep ref'))
    assert.equal(fs.statSync(credentials).mode & 0o777, 0o600)
    const config = { kind: 'defaults', provider: 'studio', model: 'beta', reasoningEffort: 'off' }
    await commit(config)
    assert.equal((await read()).defaults.model, 'beta')
    assert.equal((await save({ kind: 'remove', route: 'studio' })).error, 'inUse')
    await commit({ ...config, provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' })
    await commit({ kind: 'remove', route: 'studio' })
    assert.deepEqual((await read()).providers.map(p => p.route), ['other'])
    assert.doesNotMatch(fs.readFileSync(credentials, 'utf8'), /secret-fixture-studio/)
  })
  await t.test('缺少实际配置时不从监控台继承默认值', async () => {
    fs.rmSync(home, { recursive: true, force: true })
    const initial = await read()
    assert.equal(fs.existsSync(home), false)
    assert.equal(initial.inheritanceUnavailable, true)
    assert.equal((await save(official)).error, 'inheritance')
    assert.equal(fs.existsSync(patch), false)
  })
  for (const selection of [{ model: 'deepseek-v4-pro' }, { reasoningEffort: 'high' }]) {
    await t.test('首次覆盖继承的默认模型，单独更改 ' + Object.keys(selection)[0], async () => {
      reset()
      const inherited = (await read()).defaults
      await commit({ kind: 'defaults', ...inherited })
      assert.equal(fs.readFileSync(patch, 'utf8'), patchText)
      const selected = { ...inherited, ...selection }
      await commit({ kind: 'defaults', ...selected })
      assert.deepEqual((await read()).defaults, selected)
      const text = fs.readFileSync(patch, 'utf8')
      assert.ok(text.startsWith(patchText))
      const added = text.slice(patchText.length)
      assert.ok(added.includes('provider: ' + selected.provider))
      assert.ok(added.includes('model: ' + selected.model))
      if (selected.reasoningEffort) assert.ok(added.includes('reasoningEffort: ' + selected.reasoningEffort))
      else assert.doesNotMatch(added, /reasoningEffort/)
    })
  }
  await t.test('关联锚点的端点拒绝写入，其他路由的端点保持原值', async () => {
    reset()
    fs.writeFileSync(patch, patchText.replace('https://other.test', '&address https://other.test') + '      linked:\n        baseURL: *address\n        api: openai-completions\n        models: [{ id: a }]\n')
    const text = fs.readFileSync(patch, 'utf8')
    assert.equal((await save({ kind: 'edit', route: 'other', baseURL: 'https://changed.test', api: 'anthropic-messages', models: ['other-model'] })).ok, false)
    assert.equal(fs.readFileSync(patch, 'utf8'), text)
  })
  await t.test('密钥独立重试，更换端点后旧密钥不可达', async () => {
    reset()
    await commit(custom, 'set', 'secret-fixture-first')
    const oldText = fs.readFileSync(patch, 'utf8')
    const r = await save({ ...custom, kind: 'edit', baseURL: 'https://new.test' }, 'set', undefined, 'secret-fixture-second')
    assert.equal(r.ok, true)
    assert.equal(fs.readFileSync(patch, 'utf8'), oldText)
    fs.chmodSync(credentials, 0o644)
    assert.equal((await call('key', { ticket: r.data.ticket })).error, 'writeKey')
    assert.deepEqual((await read()).pending, { ticket: r.data.ticket, route: 'studio', step: 'writeKey' })
    fs.chmodSync(credentials, 0o600)
    assert.equal((await call('key', { ticket: r.data.ticket })).ok, true)
    assert.equal((await read()).pending, null)
    const ref = fs.readFileSync(patch, 'utf8').match(/apiKeyEnv: (\S+)/)[1]
    assert.notEqual(ref, oldText.match(/apiKeyEnv: (\S+)/)[1])
    assert.ok(fs.readFileSync(credentials, 'utf8').includes(ref + ': secret-fixture-second'))
    assert.doesNotMatch(fs.readFileSync(credentials, 'utf8'), /secret-fixture-first/)
  })
  for (const [stop, step] of [['写入密钥', 'writeKey'], ['切换配置', 'switchSettings'], ['回收旧引用', 'removeOldKey']]) {
    await t.test(stop + '写盘失败时，生效的配置始终能找到对应密钥，原票据可重试', async () => {
      reset()
      await commit(custom, 'set', 'secret-fixture-before')
      const oldConfig = fs.readFileSync(patch, 'utf8')
      const oldRef = oldConfig.match(/apiKeyEnv: (\S+)/)[1]
      const change = { ...custom, kind: 'edit', baseURL: 'https://new.test' }
      const { ticket } = (await save(change, 'set', undefined, 'secret-fixture-after')).data
      let switched = false
      onRename(path => {
        if (path === patch) {
          if (stop === '切换配置') throw Error('模拟配置写入失败')
          switched = true
        }
        if (stop === '写入密钥' && path === credentials) throw Error('模拟密钥写入失败')
        if (switched && path === credentials) throw Error('模拟旧引用清理失败')
      })
      try {
        assert.deepEqual(await call('key', { ticket }), { ok: false, error: step })
        assert.deepEqual((await read()).pending, { ticket, route: 'studio', step })
        const current = fs.readFileSync(patch, 'utf8')
        const ref = current.match(/apiKeyEnv: (\S+)/)[1]
        const refs = fs.readFileSync(credentials, 'utf8')
        assert.equal(current === oldConfig, !switched)
        assert.equal(ref === oldRef, !switched)
        assert.ok(refs.includes(oldRef + ': secret-fixture-before'))
        assert.equal(refs.includes('secret-fixture-after'), step !== 'writeKey')
        assert.ok(refs.includes(ref + ': secret-fixture-' + (switched ? 'after' : 'before')))
      } finally { onRename(undefined) }
      const writes = []
      onRename(path => writes.push(path))
      try { assert.equal((await call('key', { ticket })).ok, true) }
      finally { onRename(undefined) }
      const sequence = [credentials, patch, credentials]
      assert.deepEqual(writes, sequence.slice(['writeKey', 'switchSettings', 'removeOldKey'].indexOf(step)))
      assert.ok(!fs.readFileSync(credentials, 'utf8').includes(oldRef))
    })
  }
  await t.test('单独保存设置或清除密钥失败时保留原设置，可以重试', async () => {
    reset()
    const edit = { ...custom, kind: 'edit' }
    await commit(custom, 'set', 'secret-fixture-before')
    const previous = fs.readFileSync(patch, 'utf8')
    onRename(path => { if (path === patch) throw Error('模拟设置写入失败') })
    try {
      assert.equal((await save({ ...edit, models: ['gamma'] })).error, 'switchSettings')
      assert.equal(fs.readFileSync(patch, 'utf8'), previous)
    } finally { onRename(undefined) }
    await commit({ ...edit, models: ['gamma'] })
    const { ticket } = (await save({ ...edit, models: ['gamma'] }, 'clear')).data
    onRename(path => { if (path === credentials) throw Error('模拟清除失败') })
    try {
      assert.equal((await call('key', { ticket })).error, 'clearKey')
      assert.equal((await read()).pending.step, 'clearKey')
      assert.ok(fs.readFileSync(credentials, 'utf8').includes('secret-fixture-before'))
    } finally { onRename(undefined) }
    assert.equal((await call('key', { ticket })).ok, true)
    assert.ok(!fs.readFileSync(credentials, 'utf8').includes('secret-fixture-before'))
  })
  await t.test('仅校验改动的提供方，保留其他提供方的运行时表达式', async () => {
    reset()
    fs.writeFileSync(patch, patchText.replace('https://other.test', '!!js dynamicEndpoint()'))
    assert.equal((await read()).providers[0].dynamic, true)
    await commit(custom)
    assert.match(fs.readFileSync(patch, 'utf8'), /baseURL: !!js dynamicEndpoint\(\)/)
  })
  await t.test('官方密钥与 .env 来源按优先级显示', async () => {
    reset()
    fs.writeFileSync(path.join(home, '.env'), 'DEEPSEEK_API_KEY=secret-fixture-home')
    assert.equal((await read()).official.source, 'homeEnv')
    fs.writeFileSync(path.join(profile, '.env'), 'DEEPSEEK_API_KEY=secret-fixture-project')
    assert.equal((await read()).official.source, 'projectEnv')
    environment.DEEPSEEK_API_KEY = 'secret-fixture-process'
    try { assert.equal((await read()).official.source, 'env') }
    finally { delete environment.DEEPSEEK_API_KEY }
    const pinned = { ...official, baseURL: 'https://shell.test/v1' }
    await commit(pinned, 'set', 'secret-fixture-one')
    await commit(pinned, 'set', 'secret-fixture-two')
    assert.equal((await read()).official.source, 'saved')
    await commit(pinned, 'clear')
    assert.equal((await read()).official.source, 'none')
    assert.equal((await save(official, 'clear')).ok, false)
    assert.equal(fs.readFileSync(credentials, 'utf8'), initialKeys)
  })
  await t.test('登录 shell 地址优先且需确认，密钥绑定到显式写盘的地址', async () => {
    reset()
    environment.DEEPSEEK_BASE_URL = 'https://process.test'
    try {
      fs.writeFileSync(path.join(home, '.env'), 'DEEPSEEK_BASE_URL=https://home.test')
      const current = (await read()).official
      assert.equal(current.endpointSource, 'loginShell')
      assert.equal(current.fallbackURL, 'https://shell.test/v1')
      assert.equal((await save(official, 'set')).error, 'confirmEndpoint')
      assert.equal(fs.readFileSync(patch, 'utf8'), patchText)
      await commit({ ...official, baseURL: current.fallbackURL }, 'set', 'secret-fixture-bound')
      assert.equal((await read()).official.endpointSource, 'configured')
      assert.match(fs.readFileSync(patch, 'utf8'), /baseURL: https:\/\/shell.test\/v1/)
    } finally { delete environment.DEEPSEEK_BASE_URL }
  })
  await t.test('桌面专用引用保留其他 profile 和 home 引用的密钥', async () => {
    reset()
    await commit(custom, 'set', 'secret-fixture-shared')
    const ref = fs.readFileSync(patch, 'utf8').match(/apiKeyEnv: (DSH_MODEL_\w+)/)[1]
    const edit = { ...custom, kind: 'edit' }
    const headless = path.join(home, 'profiles/headless')
    fs.mkdirSync(headless)
    fs.writeFileSync(path.join(headless, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
    const second = path.join(headless, 'cordis.patch.yml')
    for (const file of [second, higher]) {
      fs.writeFileSync(file, '- id: search\n  config: { apiKeyEnv: ' + ref + ' }\n')
      assert.equal((await read()).providers.find(p => p.route === 'studio').shared, true)
      assert.equal((await save(edit, 'clear')).error, 'shared')
      assert.match(fs.readFileSync(credentials, 'utf8'), /secret-fixture-shared/)
      fs.unlinkSync(file)
    }
    const ticket = (await save(edit, 'clear')).data.ticket
    fs.writeFileSync(second, '- id: search\n  config: { apiKeyEnv: ' + ref + ' }\n')
    assert.equal((await call('key', { ticket })).error, 'shared')
    await commit(edit, 'separate', 'secret-fixture-private')
    assert.ok(!fs.readFileSync(patch, 'utf8').includes(ref))
    assert.ok(fs.readFileSync(credentials, 'utf8').includes(ref + ': secret-fixture-shared'))
    await commit(edit, 'clear')
    assert.match(fs.readFileSync(credentials, 'utf8'), /secret-fixture-shared/)
  })
  await t.test('headless 继承官方默认引用时，分离桌面密钥不会删除或替换原值', async () => {
    reset()
    const headless = path.join(home, 'profiles', 'headless')
    fs.mkdirSync(headless)
    installBundles(headless)
    fs.copyFileSync(path.join(profile, 'package.json'), path.join(headless, 'package.json'))
    fs.appendFileSync(patch, '- id: web-search-deepseek\n  config: { apiKeyEnv: DESKTOP_SEARCH }\n')
    fs.writeFileSync(credentials, initialKeys.replace('refs:\n', 'refs:\n  DEEPSEEK_API_KEY: secret-fixture-headless\n'))
    assert.equal((await read()).official.shared, true)
    assert.equal((await save(official, 'clear')).error, 'shared')
    await commit({ ...official, baseURL: 'https://desktop.test/v1' }, 'separate', 'secret-fixture-desktop')
    const text = fs.readFileSync(credentials, 'utf8')
    assert.match(text, /DEEPSEEK_API_KEY: secret-fixture-headless/)
    assert.match(text, /DSH_MODEL_\w+: secret-fixture-desktop/)
    assert.ok(!fs.existsSync(path.join(headless, 'cordis.patch.yml')))
  })
  await t.test('桌面搜索只覆盖 maxUses 时仍共用插件默认密钥', async () => {
    reset()
    fs.appendFileSync(patch, '- id: web-search-deepseek\n  config: { maxUses: 2 }\n')
    const keys = initialKeys.replace('refs:\n', 'refs:\n  DEEPSEEK_API_KEY: secret-fixture-search\n')
    fs.writeFileSync(credentials, keys)
    const current = (await read()).official
    assert.equal(current.shared, true)
    assert.equal(current.canClear, false)
    assert.equal((await save(official, 'clear')).error, 'shared')
    assert.equal((await save({ ...official, baseURL: 'https://shell.test/v1' }, 'set')).error, 'shared')
    assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
    const pinned = { ...official, baseURL: 'https://shell.test/v1' }
    await commit(pinned, 'separate', 'secret-fixture-desktop')
    await commit(pinned, 'clear')
    assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
  })
  await t.test('清除前复查其他 profile 新加载的插件及其默认引用', async () => {
    reset()
    fs.appendFileSync(patch, '- id: web-search-deepseek\n  config: { apiKeyEnv: DESKTOP_SEARCH }\n')
    const keys = initialKeys.replace('refs:\n', 'refs:\n  DEEPSEEK_API_KEY: secret-fixture-other-profile\n')
    fs.writeFileSync(credentials, keys)
    assert.equal((await read()).official.canClear, true)
    const { ticket } = (await save(official, 'clear')).data
    const sibling = path.join(home, 'profiles', 'headless')
    fs.mkdirSync(sibling)
    installManifest(sibling, '@deepseek-ai/dsh-web-search-deepseek')
    fs.writeFileSync(path.join(sibling, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['search-bundle'] } } }))
    const bundle = path.join(sibling, 'node_modules/search-bundle')
    fs.mkdirSync(bundle)
    fs.writeFileSync(path.join(bundle, 'package.json'), JSON.stringify({ dsh: { bundle: { patch: 'search.yml' } } }))
    const row = '- insert:\n    - name: "@deepseek-ai/dsh-web-search-deepseek"\n      id: another-search\n'
    fs.writeFileSync(path.join(bundle, 'search.yml'), row)
    assert.equal((await call('key', { ticket })).error, 'shared')
    assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
    assert.equal((await read()).official.canClear, false)
    fs.writeFileSync(path.join(bundle, 'search.yml'), row + '      config: { apiKeyEnv: HEADLESS_SEARCH }\n')
    assert.equal((await read()).official.canClear, true)
    installManifest(sibling, '@deepseek-ai/dsh-deepseek-auth')
    fs.appendFileSync(path.join(bundle, 'search.yml'), '    - name: "@deepseek-ai/dsh-deepseek-auth"\n      id: auth\n')
    assert.equal((await save(official, 'clear')).error, 'shared')
    assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
  })
  await t.test('搜索和抓取自设端点且省略凭据时保护各自的默认密钥', async () => {
    reset()
    const base = patchText + '- id: web-search-deepseek\n  config: { apiKeyEnv: SEARCH_KEY }\n'
    const keys = initialKeys.replace('refs:\n', 'refs:\n  DEEPSEEK_API_KEY: secret-fixture-web\n')
    fs.writeFileSync(credentials, keys)
    for (const capability of ['search', 'fetch']) {
      const config = base + '- id: web-deepseek-api\n  config:\n    ' + capability + 'BaseURL: https://web.test\n'
      fs.writeFileSync(patch, config)
      assert.equal((await save(official, 'clear')).error, 'shared')
      assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
      fs.writeFileSync(patch, config + '    ' + capability + 'ApiKeyEnv: WEB_KEY\n')
      assert.equal((await read()).official.canClear, true)
    }
  })
  await t.test('未知插件或版本使凭据独占性无法确认时保留已保存的值', async () => {
    reset()
    await commit(custom, 'set', 'secret-fixture-protected')
    const keys = fs.readFileSync(credentials, 'utf8')
    const text = fs.readFileSync(patch, 'utf8')
    const edit = { ...custom, kind: 'edit' }
    fs.appendFileSync(patch, '- insert:\n    - id: custom-search\n      name: third-party-search\n')
    assert.equal((await save(edit, 'clear')).error, 'shared')
    fs.writeFileSync(patch, text)
    assert.equal((await read()).providers.find(p => p.route === custom.route).canClear, true)
    const file = path.join(profile, 'node_modules/@deepseek-ai/dsh-web-search-deepseek/package.json')
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
    fs.writeFileSync(file, JSON.stringify({ ...pkg, version: '10.0.0' }))
    assert.equal((await save(edit, 'clear')).error, 'shared')
    assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
  })
  await t.test('按安装包优先级继承，只落盘改动的字段，无法表达差异时保留原配置', async () => {
    reset()
    const archive = path.join(path.dirname(home), 'Installed Harness.app/Contents/Resources/app.asar')
    const runtime = path.join(archive, 'dsh')
    installBundles(runtime)
    fs.writeFileSync(path.join(archive, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-desktop' }))
    try {
      const bundle = path.join(runtime, 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml')
      fs.appendFileSync(bundle, '\n- id: llm-deepseek\n  config: { maxTokens: 650 }\n')
      assert.equal((await read()).official.maxTokens, 650)
      assert.equal((await save({ kind: 'official', maxTokens: 650, baseURL: 'https://user.test' })).error, 'wholeBlock')
      assert.equal(fs.readFileSync(patch, 'utf8'), patchText)
      await commit({ ...official, maxTokens: 750 })
      assert.match(fs.readFileSync(patch, 'utf8').slice(patchText.length), /config:\s+maxTokens: 750\s*$/)
      fs.unlinkSync(bundle)
      assert.equal((await read()).inheritanceUnavailable, true)
      assert.equal((await save(official)).error, 'inheritance')
    } finally { fs.rmSync(path.join(path.dirname(home), 'Installed Harness.app'), {recursive: true, force: true}) }
  })
  await t.test('在 profile 自己插入的插件内修改目标字段', async () => {
    reset()
    const inserted = '- insert:\n    - id: llm-deepseek\n      name: "@deepseek-ai/dsh-llm-deepseek-api-key"\n      config:\n        maxTokens: 300 # original\n        thinking: disabled\n'
    // Replace the bundle declaration so this profile's insert is the unique owner.
    const base = path.join(profile, 'node_modules/@deepseek-ai/dsh-base/cordis.patch.yml')
    fs.writeFileSync(base, fs.readFileSync(base, 'utf8').replace('- id: llm-deepseek\n', '- id: upstream-official\n'))
    fs.appendFileSync(patch, inserted)
    await commit({ ...official, maxTokens: 400 })
    assert.equal(fs.readFileSync(patch, 'utf8'), patchText + inserted.replace('300', '400'))
  })
  await t.test('禁用及无法解析的提供方不能选作默认', async () => {
    reset()
    fs.appendFileSync(patch, '      broken:\n        api: openai-completions\n        baseURL: https://broken.test\n        requestImageBudgetCount: 1000\n        maxRequestImageBytes: 80\n        models: [{ id: m }]\n- id: llm-deepseek\n  disabled: true\n')
    const data = await read()
    assert.deepEqual(data.official.efforts, {})
    assert.deepEqual(data.providers.find(p => p.route === 'broken').efforts, {})
    for (const [provider, model] of [['deepseek-official', 'deepseek-flash'], ['broken','m']]) {
      assert.equal((await save({ kind: 'defaults', provider, model, reasoningEffort: '' })).error, 'invalid')
    }
  })
  await t.test('拒绝非法字段、引用、端点、模型和过期版本', async () => {
    reset()
    for (const change of [{ ...custom, apiKeyEnv: 'OTHER_KEY' }, { ...custom, path: higher }, { ...custom, route: '__proto__' },
      { ...custom, baseURL: 'file:///tmp/secret-fixture' }, { ...official, baseURL: 'https://user:secret-fixture@host' },
      { ...custom, api: 'unknown' }, { ...custom, models: ['a', 'a'] }, { ...official, maxTokens: -1 },
      { kind: 'defaults', provider: 'other', model: 'missing', reasoningEffort: '' }]) {
      assert.equal((await save(change)).ok, false)
    }
    const stale = (await read()).version
    fs.appendFileSync(patch, '# concurrent write\n')
    assert.equal((await save(custom, 'keep', stale)).error, 'stale')
    assert.equal(fs.readFileSync(patch, 'utf8'), patchText + '# concurrent write\n')
    fs.appendFileSync(patch, '- id: llm-deepseek\n  config: { thinking: invalid-value }\n')
    assert.equal((await save({ ...official, maxTokens: 10 })).ok, false)
  })
  await t.test('高层整块覆盖时拒写，未覆盖的插件仍可编辑', async () => {
    reset()
    fs.writeFileSync(higher, '- id: llm-pi-ai\n  config: { providers: {} }\n')
    assert.equal((await read()).covered.providers, true)
    assert.equal((await save(custom)).error, 'covered')
    await commit({ ...official, maxTokens: 2000 })
    assert.equal((await read()).official.maxTokens, 2000)
  })
  await t.test('拒绝符号链接和权限过宽的凭据文件，诊断脱敏', async () => {
    reset()
    fs.chmodSync(credentials, 0o644)
    assert.equal((await call('read')).ok, false)
    fs.chmodSync(credentials, 0o600)
    fs.writeFileSync(credentials, 'version: [secret-fixture\n')
    assert.equal((await call('read')).ok, false)
    for (const file of [credentials, patch, higher, path.join(profile, '.env'), path.join(home, '.env')]) {
      reset()
      fs.rmSync(file, { force: true })
      fs.symlinkSync(path.join(path.dirname(home), 'outside.txt'), file)
      assert.equal((await call('read')).ok, false)
    }
    reset()
    fs.renameSync(profile, profile + '-outside')
    fs.symlinkSync(profile + '-outside', profile)
    assert.equal((await call('read')).ok, false)
  })
  await t.test('拒绝跨提供方清除密钥以及修改配置后重放密钥请求', async () => {
    reset()
    fs.writeFileSync(patch, patchText.replace('api: anthropic-messages', 'apiKeyEnv: DEEPSEEK_API_KEY\n        api: anthropic-messages'))
    fs.writeFileSync(credentials, initialKeys.replace('refs:\n', 'refs:\n  DEEPSEEK_API_KEY: secret-fixture-shared\n'))
    assert.equal((await save(official, 'clear')).ok, false)
    const r = await save(custom, 'set')
    assert.equal(r.ok, true)
    fs.appendFileSync(patch, '# edited\n')
    assert.equal((await call('key', { ticket: r.data.ticket })).error, 'stale')
    assert.doesNotMatch(fs.readFileSync(credentials, 'utf8'), /secret-fixture-stale/)
  })
  for (const reused of [false, true]) {
    await t.test('端点不变时切换失败保留原密钥，票据作废后按当前引用清理，其他配置接管=' + reused, async () => {
      reset()
      await commit(custom, 'set', 'secret-fixture-original')
      const before = fs.readFileSync(patch, 'utf8')
      const edit = { ...custom, kind: 'edit', models: ['gamma'] }
      const { ticket } = (await save(edit, 'set', undefined, 'secret-fixture-staged')).data
      onRename(file => { if (file === patch) throw Error('模拟切换失败') })
      try { assert.deepEqual(await call('key', { ticket }), { ok: false, error: 'switchSettings' }) }
      finally { onRename(undefined) }
      assert.equal(fs.readFileSync(patch, 'utf8'), before)
      const refs = fs.readFileSync(credentials, 'utf8')
      const original = before.match(/apiKeyEnv: (DSH_MODEL_\w+)/)[1]
      const staged = refs.match(/(DSH_MODEL_\w+): secret-fixture-staged/)[1]
      assert.notEqual(original, staged)
      assert.ok(refs.includes(original + ': secret-fixture-original'))
      fs.appendFileSync(patch, reused ? '- id: web-search-deepseek\n  config: { apiKeyEnv: ' + staged + ' }\n' : '# changed\n')
      assert.equal((await call('key', { ticket })).error, 'stale')
      const remaining = fs.readFileSync(credentials, 'utf8')
      assert.ok(remaining.includes(original + ': secret-fixture-original'))
      assert.equal(remaining.includes(staged + ': secret-fixture-staged'), reused)
    })
  }
  await t.test('配置切换期间另一个配置开始使用密钥时，保留生效中的密钥', async () => {
    reset()
    await commit(custom, 'set', 'secret-fixture-live')
    const ref = fs.readFileSync(patch, 'utf8').match(/apiKeyEnv: (DSH_MODEL_\w+)/)[1]
    const { ticket } = (await save({ ...custom, kind: 'edit', models: ['gamma'] }, 'clear')).data
    onRename(file => {
      if (file !== patch) return
      const sibling = path.join(home, 'profiles/headless')
      fs.mkdirSync(sibling)
      fs.writeFileSync(path.join(sibling, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
      fs.writeFileSync(path.join(sibling, 'cordis.patch.yml'), '- id: search\n  config: { apiKeyEnv: ' + ref + ' }\n')
    })
    try { assert.equal((await call('key', { ticket })).error, 'removeOldKey') }
    finally { onRename(undefined) }
    assert.equal((await call('key', { ticket })).error, 'shared')
    assert.ok(fs.readFileSync(credentials, 'utf8').includes(ref + ': secret-fixture-live'))
  })
  await t.test('传统引用在端点和密钥一起更换成功后仍保留', async () => {
    reset()
    const route = 'other'
    fs.writeFileSync(patch, patchText.replace('api: anthropic-messages', 'apiKeyEnv: OTHER_API_KEY\n        api: anthropic-messages'))
    fs.writeFileSync(credentials, initialKeys.replace('refs:\n', 'refs:\n  OTHER_API_KEY: secret-fixture-legacy\n'))
    await commit({ kind: 'edit', route, api: 'anthropic-messages', baseURL: 'https://new.example', models: ['other-model'] },
      'set', 'secret-fixture-new')
    const selected = fs.readFileSync(patch, 'utf8').match(/apiKeyEnv: (DSH_MODEL_\w+)/)[1]
    const refs = fs.readFileSync(credentials, 'utf8')
    assert.ok(refs.includes(selected + ': secret-fixture-new'))
    assert.ok(refs.includes('OTHER_API_KEY: secret-fixture-legacy'))
  })
  await t.test('旧版本回收记录里的传统引用也保留原值', async () => {
    reset()
    const keys = initialKeys.replace('refs:\n', 'refs:\n  STUDIO_API_KEY: secret-fixture-legacy\n')
    fs.writeFileSync(credentials, keys)
    const marker = path.join(home, '.monitor-model-cleanup.json')
    fs.writeFileSync(marker, JSON.stringify([{ route: 'studio', ref: 'STUDIO_API_KEY' }]), { mode: 0o600 })
    await read()
    assert.equal(fs.existsSync(marker), false)
    assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
  })
  for (const shared of [false, true]) {
    await t.test('未知插件下重试自己的暂存引用，显式共享=' + shared, async () => {
      reset()
      fs.appendFileSync(patch, '- insert:\n    - id: unknown\n      name: third-party-search\n')
      const { ticket } = (await save(custom, 'set')).data
      onRename(file => { if (file === patch) throw Error('模拟切换失败') })
      try { assert.equal((await call('key', { ticket })).error, 'switchSettings') }
      finally { onRename(undefined) }
      const staged = fs.readFileSync(credentials, 'utf8').match(/(DSH_MODEL_\w+): secret-fixture-draft/)[1]
      const marker = path.join(home, '.monitor-model-cleanup.json')
      if (shared) {
        const sibling = path.join(home, 'profiles/headless')
        fs.mkdirSync(sibling)
        fs.writeFileSync(path.join(sibling, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: [] } } }))
        fs.writeFileSync(path.join(sibling, 'cordis.patch.yml'), '- id: search\n  config: { apiKeyEnv: ' + staged + ' }\n')
        assert.equal((await call('key', { ticket })).error, 'shared')
        assert.ok(!fs.readFileSync(patch, 'utf8').includes(staged))
      } else {
        assert.deepEqual(await call('key', { ticket }), { ok: true, data: null })
        assert.ok(fs.readFileSync(patch, 'utf8').includes('apiKeyEnv: ' + staged))
        assert.equal(fs.existsSync(marker), false)
      }
      assert.ok(fs.readFileSync(credentials, 'utf8').includes(staged + ': secret-fixture-draft'))
    })
  }
  await t.test('未知插件下恢复时剔除已生效和已不存在的引用，保留无法核实的候选', async () => {
    reset()
    await commit(custom, 'set', 'secret-fixture-live')
    const live = fs.readFileSync(patch, 'utf8').match(/apiKeyEnv: (DSH_MODEL_\w+)/)[1]
    const unresolved = live.slice(0, -32) + '0'.repeat(32)
    const absent = live.slice(0, -32) + '1'.repeat(32)
    const marker = path.join(home, '.monitor-model-cleanup.json')
    const candidate = ref => ({ route: custom.route, ref })
    fs.writeFileSync(marker, JSON.stringify([live, absent, unresolved].map(candidate)), { mode: 0o600 })
    fs.appendFileSync(patch, '- insert:\n    - id: unknown\n      name: third-party-search\n')
    const original = fs.readFileSync(credentials, 'utf8')
    const keys = original.replace('refs:\n', 'refs:\n  ' + unresolved + ': secret-fixture-unresolved\n')
    fs.writeFileSync(credentials, keys)
    await read()
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, 'utf8')), [candidate(unresolved)])
    assert.equal(fs.readFileSync(credentials, 'utf8'), keys)
    fs.writeFileSync(credentials, original)
    await read()
    assert.equal(fs.existsSync(marker), false)
  })
  await t.test('成功回执丢失后原票据可重复读取成功，无额外写入', async () => {
    reset()
    const { ticket } = (await save(custom, 'set')).data
    const result = { ok: true, data: null }
    assert.deepEqual(await call('key', { ticket }), result)
    onRename(() => { throw Error('重复确认不应写盘') })
    try { assert.deepEqual(await call('key', { ticket }), result) }
    finally { onRename(undefined) }
  })
  for (const switched of [false, true]) {
    await t.test('进程重启后只清理未生效引用，配置已切换=' + switched, async () => {
      reset()
      await commit(custom, 'set', 'secret-fixture-first')
      const edit = { ...custom, kind: 'edit', models: ['gamma'] }
      const { ticket } = (await save(edit, 'set', undefined, 'secret-fixture-second')).data
      let switching = false
      onRename(file => {
        if (file === patch) {
          if (!switched) throw Error('模拟切换中断')
          switching = true
        }
        if (switching && file === credentials) throw Error('模拟回收中断')
      })
      try { assert.equal((await call('key', { ticket })).error, switched ? 'removeOldKey' : 'switchSettings') }
      finally { onRename(undefined) }
      assert.doesNotMatch(fs.readFileSync(path.join(home, '.monitor-model-cleanup.json'), 'utf8'), /secret-fixture/)
      await restart()
      assert.equal((await read()).pending, null)
      const refs = fs.readFileSync(credentials, 'utf8')
      assert.equal(refs.includes('secret-fixture-first'), !switched)
      assert.equal(refs.includes('secret-fixture-second'), switched)
    })
  }
  await t.test('登录环境没有可核实的地址时要求显式填写，不会保存默认公网地址', async () => {
    reset()
    delete environment.COMPANY_GATEWAY
    await restart()
    const current = (await read()).official
    assert.equal(current.endpointSource, 'unknownEndpoint')
    assert.equal(current.fallbackURL, '')
    assert.equal((await save(official, 'set')).error, 'confirmEndpoint')
    assert.equal(fs.readFileSync(credentials, 'utf8'), initialKeys)
    assert.equal(fs.readFileSync(patch, 'utf8'), patchText)
  })

}
