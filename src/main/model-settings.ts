import { constants } from 'node:fs'
import { lstat, mkdir, open, readFile, readdir, realpath, rm } from 'node:fs/promises'
import { app } from 'electron'
import { homedir } from 'node:os'
import { probeLoginShell } from './login-shell-environment.ts'
import { evaluatePluginCompatibility } from '../shared/app-boot/plugin-compatibility.ts'
import { dirname, join, resolve, sep } from 'node:path'
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual, parseEnv } from 'node:util'
import Schema from '../shared/schemastery/index.ts'
import { withFileLock, writeFileAtomic } from '../shared/atomic-write/index.ts'
import { resolveDshHome } from '../shared/home-paths/index.ts'
import { credentialRef, normalizeApiKey } from '../shared/credentials/index.ts'
import { applyPatches, type PatchOptions } from '../shared/include/patch.ts'
import { isAlias, isMap, isNode, isScalar, isSeq, visit, parseProfileDocument } from '../shared/config-editor/document.ts'
import { parseCredentialsDocument, renderRef } from '../shared/credentials-local/document.ts'
import type {
  KeySource,
  ModelChange,
  ModelSettingsBridge,
  ModelSaveStep,
  ModelSnapshot,
  ProviderView,
  SettingsFailure,
} from '../renderer/workbench/ModelSettings.tsx'

const plugins = { official: 'llm-deepseek', providers: 'llm-pi-ai', defaults: 'agent-default-model' } as const
type Section = keyof typeof plugins
type Fields = Record<string, unknown>
type Path = (string | number)[]
type Document = ReturnType<typeof parseProfileDocument>
type CredentialField = { path: (string | null)[]; fallback?: string }
type Resources = {
  schemas: Record<Section, Schema>
  catalog: Record<string, { defaultBaseURL?: string; baseURLEnv?: string[]; env: string[]; models: string[] }>
  credentialPlugins: Record<string, { pkgName: string; version: string; slots: CredentialField[] }>
  officialURL: string
  protocols: string[]
}
const officialRoute = 'deepseek-official'
const officialKey = 'DEEPSEEK_API_KEY'
const tag = 'tag:yaml.org,2002:js'
const errors = new Set<SettingsFailure>(['invalid', 'stale', 'covered', 'unavailable', 'inUse', 'shared', 'confirmEndpoint', 'inheritance', 'wholeBlock', 'writeKey', 'switchSettings', 'removeOldKey', 'clearKey'])

function fail(code: SettingsFailure = 'invalid'): never { throw new Error(code) }
function check(condition: unknown, code?: SettingsFailure): asserts condition { if (!condition) fail(code) }
function fields(value: unknown): Fields {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Fields
}
function exact(value: unknown, names: string[]): Fields {
  const raw = fields(value)
  check(Object.keys(raw).every(k => names.includes(k)) && names.every(k => Object.hasOwn(raw, k)))
  return raw
}
function routeId(value: unknown): asserts value is string {
  modelId(value)
  check(!Object.hasOwn(Object.prototype, value) && value !== 'prototype')
}
function modelId(value: unknown): asserts value is string {
  check(typeof value === 'string' && value.trim() === value && value.length > 0 && !/[\x00-\x1f\x7f]/u.test(value))
}
function endpoint(value: unknown): asserts value is string {
  check(typeof value === 'string' && /^https?:\/\//u.test(value) && value.trim() === value)
  const url = URL.parse(value)
  check(url && !url.username && !url.password && !/[?#\\\s]/u.test(value))
}
function changeOf(value: unknown): ModelChange {
  const raw = fields(value)
  switch (raw.kind) {
    case 'official':
      exact(raw, ['kind', 'baseURL', 'maxTokens'])
      if (raw.baseURL !== '') endpoint(raw.baseURL)
      check(raw.maxTokens === null || (Number.isSafeInteger(raw.maxTokens) && Number(raw.maxTokens) > 0))
      break
    case 'add': case 'edit':
      exact(raw, ['kind', 'route', 'api', 'baseURL', 'models'])
      routeId(raw.route)
      check(raw.route !== officialRoute && raw.route !== 'deepseek-account')
      check(typeof raw.api === 'string' && typeof raw.baseURL === 'string')
      if (raw.baseURL) endpoint(raw.baseURL)
      check(Array.isArray(raw.models))
      raw.models.forEach(modelId)
      check(new Set(raw.models).size === raw.models.length)
      break
    case 'remove':
      exact(raw, ['kind', 'route'])
      routeId(raw.route)
      break
    case 'defaults':
      exact(raw, ['kind', 'provider', 'model', 'reasoningEffort'])
      routeId(raw.provider)
      modelId(raw.model)
      check(typeof raw.reasoningEffort === 'string')
      break
    default: fail()
  }
  return raw as ModelChange
}

async function result<T>(action: () => Promise<T>) {
  try { return { ok: true as const, data: await action() } }
  catch (error) {
    const code = error instanceof Error ? error.message as SettingsFailure : 'unavailable'
    return { ok: false as const, error: errors.has(code) ? code : 'unavailable' as const }
  }
}

/** 在同一文件句柄上校验和读取。指定禁止的权限位时也核对文件所有者。 */
export async function localFile(filename: string, forbiddenMode = 0, maxBytes = Infinity): Promise<string | undefined> {
  let handle
  try { handle = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error }
  try {
    const stat = await handle.stat()
    check(stat.isFile() && stat.nlink === 1 && stat.size <= maxBytes, 'unavailable')
    if (forbiddenMode) check(stat.uid === process.getuid?.() && !(stat.mode & forbiddenMode), 'unavailable')
    return await handle.readFile('utf8')
  } finally { await handle.close() }
}

export async function readCredentialRef(ref: string) {
  const home = resolveDshHome()
  check((await lstat(home)).isDirectory(), 'unavailable')
  const filename = join(home, '.credentials.yaml')
  const text = await localFile(filename, 0o077)
  return text === undefined ? undefined : parseCredentialsDocument(text, filename).refs.get(ref)
}

function yaml(text: string | undefined) {
  const doc = parseProfileDocument(text ?? '[]\n')
  check(!doc.errors.length && !doc.warnings.length && isSeq(doc.contents), 'unavailable')
  return doc
}
function rows(doc: Document): PatchOptions[] {
  const copy = doc.clone()
  visit(copy, { Scalar(_, node) {
    if (node.tag === tag) return copy.createNode({ __jsExpr: node.value })
  } })
  return copy.toJS()
}
/** Restore the source spelling of unchanged YAML subtrees after the AST edit. */
function preserveYaml(before: string | undefined, after: string): string {
  if (!before) return after
  const oldDoc = parseProfileDocument(before)
  const newDoc = parseProfileDocument(after)
  const splices: { start: number; end: number; text: string }[] = []
  function match(old: unknown, next: unknown) {
    if (!isNode(old) || !isNode(next) || !old.range || !next.range) return
    if (old.tag === next.tag && old.anchor === next.anchor && old.comment === next.comment
      && old.commentBefore === next.commentBefore && isDeepStrictEqual(old.toJSON(), next.toJSON())) {
      const original = before!.slice(old.range[0], old.range[2])
      const rendered = after.slice(next.range[0], next.range[2])
      if (original !== rendered) splices.push({ start: next.range[0], end: next.range[2], text: original })
      return
    }
    if (isMap(old) && isMap(next)) for (const pair of next.items) {
      if (isScalar(pair.key)) match(old.get(pair.key.value, true), pair.value)
    }
    if (isSeq(old) && isSeq(next)) next.items.forEach((item, i) => match(old.items[i], item))
  }
  match(oldDoc.contents, newDoc.contents)
  let out = after
  for (const change of splices.reverse()) out = out.slice(0, change.start) + change.text + out.slice(change.end)
  const verified = parseProfileDocument(out)
  check(!verified.errors.length && isDeepStrictEqual(verified.toJS(), newDoc.toJS()), 'unavailable')
  return out
}
function expr(value: unknown) {
  return value !== null && typeof value === 'object' && Object.hasOwn(value, '__jsExpr')
}
function hasExpression(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  return expr(value) || Object.values(value).some(hasExpression)
}
function scopedPrefix(route: string) {
  return 'DSH_MODEL_' + createHash('sha256').update(route).digest('hex').toUpperCase() + '_'
}
function owned(route: string, ref: string) {
  if (ref === officialKey) return route === officialRoute
  const suffix = ref.slice(scopedPrefix(route).length)
  return (ref.startsWith(scopedPrefix(route)) && /^[A-F0-9]{32}$/u.test(suffix))
    || (route !== officialRoute && ref === route.toUpperCase().replace(/[^A-Z0-9]+/gu, '_') + '_API_KEY')
}

function independent(doc: Document, path: Path) {
  for (let i = 0; i <= path.length; i++) {
    const node = doc.getIn(path.slice(0, i), true)
    check(!isAlias(node) && !(isNode(node) && 'anchor' in node && node.anchor))
  }
}

function embeddedConfig(doc: Document, path: Path, id: string): Path | undefined {
  const list = doc.getIn(path, true)
  if (!isSeq(list)) return
  for (const [index, node] of list.items.entries()) {
    if (!isMap(node)) continue
    const config = [...path, index, 'config']
    if (node.get('id') === id) return config
    if (node.get('group')) {
      const nested = embeddedConfig(doc, config, id)
      if (nested) return nested
    }
  }
}

// A fresh Cordis config replaces its inherited block. Only persist a delta when it
// accounts for every existing leaf; writing an untouched leaf would pin the bundle value.
function coversInherited(value: unknown, paths: Path[]): boolean {
  if (paths.some(path => !path.length)) return true
  if (!value || typeof value !== 'object' || Array.isArray(value) || expr(value)) return false
  return Object.entries(value).every(([key, child]) =>
    coversInherited(child, paths.filter(path => path[0] === key).map(path => path.slice(1))))
}

async function installedRuntime() {
  let registered: string | undefined
  try { registered = (await app.getApplicationInfoForProtocol('dsh:')).path }
  catch { /* Launch Services may have no registered Harness. */ }
  const candidates = [registered, '/Applications/DeepSeek Harness.app', join(homedir(), 'Applications/DeepSeek Harness.app')]
  for (const path of candidates) {
    if (!path?.endsWith('.app')) continue
    const archive = join(path, 'Contents/Resources/app.asar')
    try {
      // 先看应用在不在：Electron 读 app.asar 里的文件时，包不存在给的错误没有代码，分不清是没装还是坏了。
      await lstat(path)
      const pkg = JSON.parse(await readFile(join(archive, 'package.json'), 'utf8'))
      if (pkg.name === '@deepseek-ai/dsh-desktop') return join(archive, 'dsh')
    } catch (error) { if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) fail('inheritance') }
  }
}

async function bundleFile(dir: string, relative: string) {
  const path = await realpath(resolve(dir, relative))
  check(path.startsWith(dir + sep), 'inheritance')
  return readFile(path, 'utf8')
}

/** Use the installation before the profile, as the desktop host does. No bundle code is loaded. */
async function bundleLayer(dir: string, manifest: string | undefined, installation: string | undefined) {
  const patches: PatchOptions[] = []
  const moduleDirs = new Map<string, string>()
  try {
    const names: unknown = manifest && JSON.parse(manifest).dsh?.profile?.bundles
    check(Array.isArray(names), 'inheritance')
    const roots = installation ? [installation, dir] : [dir]
    for (const root of [...roots, dirname(dir)]) {
      const realRoot = await realpath(root)
      moduleDirs.set(join(realRoot, 'node_modules'), realRoot)
      if (root === installation) moduleDirs.set(join(realRoot, 'node_modules/@deepseek-ai/dsh/node_modules'), realRoot)
    }
    for (const name of names) {
      check(typeof name === 'string' && /^(?:@[a-z0-9_-]+\/)?[a-z0-9][a-z0-9._-]*$/u.test(name))
      let found = false
      for (const root of roots) {
        const modules = join(root, 'node_modules')
        const candidates = root === dir ? [join(modules, name)] : [join(modules, '@deepseek-ai/dsh/node_modules', name), join(modules, name)]
        for (const candidate of candidates) {
          let pkgDir
          try { pkgDir = await realpath(candidate) }
          catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) continue; throw error }
          const realRoot = await realpath(root)
          check(pkgDir.startsWith(realRoot + sep), 'inheritance')
          const pkg = JSON.parse(await bundleFile(pkgDir, 'package.json'))
          const bundle = pkg.dsh?.bundle
          found = true
          if (bundle?.platforms && !bundle.platforms.includes(process.platform)) break
          if (pkg.engines?.dsh !== undefined || Object.entries(pkg.peerDependencies ?? {}).some(([id, range]) =>
            /^@deepseek-ai\/dsh(?:-|$)/u.test(id) && !['workspace:*', 'workspace:~', 'workspace:^'].includes(String(range)))) {
            const runtimeRoot = installation ?? dir
            const version = JSON.parse(await bundleFile(await realpath(runtimeRoot), 'node_modules/@deepseek-ai/dsh/package.json')).version
            const exemptions = JSON.parse(await localFile(join(dir, 'compatibility.json')) ?? '{}')
            const issue = evaluatePluginCompatibility(pkg, exemptions, version)
            if (issue && !issue.exempted) break
          }
          for (const file of [bundle?.patch].flat()) {
            check(typeof file === 'string')
            patches.push(...rows(yaml(await bundleFile(pkgDir, file))))
          }
          // A bundle can carry its own dependency, including beside the bundle in a pnpm virtual store.
          for (let parent = pkgDir; parent.startsWith(realRoot + sep); parent = dirname(parent)) {
            const modules = join(parent, 'node_modules')
            try {
              await lstat(modules)
              moduleDirs.set(modules, realRoot)
            } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
          }
          break
        }
        if (found) break
      }
      check(found)
    }
    return { known: true, patches, moduleDirs }
  } catch { return { known: false, patches: [], moduleDirs } }
}

function references(value: unknown, ref: string, field = ''): boolean {
  if (typeof value === 'string') return value === ref || value.includes('${credential:' + ref + '}')
  if (expr(value)) return /(?:apiKeyEnv|credentialRef|providers|config)$/iu.test(field) || String(fields(value).__jsExpr).includes(ref)
  return !!value && typeof value === 'object' && Object.entries(value).some(([key, v]) => references(v, ref, key))
}

function usesCredentialField(config: unknown, path: CredentialField['path'], fallback: string | undefined, ref: string): boolean {
  if (expr(config)) return true
  const [key, ...rest] = path
  if (key === undefined) return (config ?? fallback) === ref
  if (key === null) return !!config && typeof config === 'object' && Object.values(config).some(v => usesCredentialField(v, rest, fallback, ref))
  const value = config && typeof config === 'object' ? (config as Fields)[key] : undefined
  return usesCredentialField(value, rest, fallback, ref)
}

/** An absent or different installed plugin version may have additional credential defaults. */
async function matchesPlugin(moduleDirs: Map<string, string>, pkgName: string, version: string) {
  let found = false
  for (const [modules, root] of moduleDirs) {
    try {
      const pkg = JSON.parse(await bundleFile(root, join(modules, pkgName, 'package.json')))
      if (pkg.name !== pkgName || pkg.version !== version) return false
      found = true
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false }
  }
  return found
}

/** Main-process model operations for one desktop installation.
 * @param schemaFile - trusted build resource beside main.cjs.
 * @param home - Harness data root.
 * @returns guarded configuration and credential operations.
 */
export function createModelSettings(schemaFile: string, home = resolveDshHome()) {
  const profile = join(home, 'profiles', 'desktop')
  const manifest = join(profile, 'package.json')
  const patch = join(profile, 'cordis.patch.yml')
  const credentials = join(home, '.credentials.yaml')
  const homePatch = join(home, 'cordis.patch.yml')
  const profileEnv = join(profile, '.env')
  const homeEnvFile = join(home, '.env')
  const journal = join(home, '.monitor-model-cleanup.json')
  const completed = new Map<string, number>()
  const salt = randomBytes(32)
  const tickets = new Map<string, { route: string; step: ModelSaveStep; view: ModelSnapshot; nextText: string | undefined; value: string | undefined; version: string; ref: string; staged: boolean; intent: 'set' | 'clear'; retire?: string }>()
  let resolver: { modelEfforts(route: string, config: Fields): Record<string, string[]> }
  let resources: Resources | undefined

  async function paths(create = false) {
    for (const dir of [home, dirname(profile), profile]) {
      try { check((await lstat(dir)).isDirectory(), 'unavailable') }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        if (!create) return
        try { await mkdir(dir, { mode: 0o700, recursive: dir === home }) }
        catch (mkdirError) { if ((mkdirError as NodeJS.ErrnoException).code !== 'EEXIST') throw mkdirError }
        check((await lstat(dir)).isDirectory(), 'unavailable')
      }
    }
  }
  async function lock<T>(file: string, run: () => Promise<T>) {
    await paths(true)
    try { check((await lstat(file + '.lock')).isFile(), 'unavailable') }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    return withFileLock(file, async () => { await paths(); return run() }, file === credentials ? { waitMs: 30_000 } : {})
  }

  async function load() {
    await paths()
    if (!resources) {
      const data: Resources = JSON.parse(await readFile(schemaFile, 'utf8'))
      for (const id of Object.keys(plugins) as Section[]) data.schemas[id] = new Schema(data.schemas[id])
      resolver = require(join(dirname(schemaFile), 'model-resolver.cjs'))
      resources = data
    }
    const res = resources
    const [packageText, text, higher, secretText, projectEnv, homeEnv] = await Promise.all([
      localFile(manifest), localFile(patch), localFile(homePatch),
      localFile(credentials, 0o077), localFile(profileEnv), localFile(homeEnvFile),
    ])
    const installation = await installedRuntime()
    const [{ known, patches: bundleRows, moduleDirs }, environment] = await Promise.all([bundleLayer(profile, packageText, installation), probeLoginShell()])
    const shell = { inspected: environment.inspected, value: environment.values.DEEPSEEK_BASE_URL }
    const doc = yaml(text)
    const lower = [...bundleRows, ...rows(doc)]
    const homeLayer = rows(yaml(higher))
    const composed = applyPatches([], [...lower, ...homeLayer])
    function flatten(list: typeof composed.data, disabled: Set<string>, parentDisabled = false): typeof composed.data {
      return list.flatMap(row => {
        const off = parentDisabled || !!row.disabled
        if (off && row.id) disabled.add(row.id)
        return [row, ...row.group && Array.isArray(row.config) ? flatten(row.config, disabled, off) : []]
      })
    }
    const disabled = new Set<string>()
    const entries = flatten(composed.data, disabled)
    function section(name: Section | 'credentials') {
      const id = name === 'credentials' ? name : plugins[name]
      const matches = entries.filter(e => e.id === id)
      const entry = matches[0]
      const owner = composed.index.key(id, 'config')
      const expected = '@deepseek-ai/dsh-' + (name === 'official' ? 'llm-deepseek-api-key' : name === 'credentials' ? 'credentials-local' : id)
      const blocked = matches.length !== 1 || !entry || entry.name !== expected || disabled.has(id) || owner.type !== 'file' && owner.index >= lower.length
      const index = owner.type === 'file' ? -1 : owner.index - bundleRows.length
      const configPath = index < 0 ? undefined : owner.type === 'embedded'
        ? embeddedConfig(doc, [index, owner.key], id) : [index, 'config']
      return { config: fields(entry?.config ?? {}), enabled: known && matches.length === 1 && entry?.name === expected && !disabled.has(id), blocked, configPath }
    }
    const official = section('official'), providers = section('providers'), defaults = section('defaults')
    const credentialSection = section('credentials')
    const externalStore = Boolean(expr(credentialSection.config) || credentialSection.config.path || credentialSection.config.dshHome || !credentialSection.enabled)
    const store = secretText === undefined ? undefined : parseCredentialsDocument(secretText, credentials)
    const refs = store?.refs ?? new Map<string, string>()
    const envs = [process.env, parseEnv(projectEnv ?? ''), parseEnv(homeEnv ?? '')]
    const sources: KeySource[] = ['env', 'projectEnv', 'homeEnv']
    function source(ref: string | undefined): KeySource {
      if (!ref) return 'none'
      if (!externalStore && refs.has(ref)) return 'saved'
      const index = envs.findIndex(env => !!env[ref])
      return sources[index] ?? 'none'
    }
    const dynamicProviders = expr(providers.config) || expr(providers.config.providers)
    const routes = dynamicProviders ? {} : fields(providers.config.providers ?? {})
    const selectedRef = (route: string) => {
      const ref = route === officialRoute ? official.config.apiKeyEnv ?? officialKey : fields(routes[route] ?? {}).apiKeyEnv
      return typeof ref === 'string' ? ref : undefined
    }
    let unknownProfile = false
    let usesUnconnectedAuth = false
    const otherEntries: typeof entries = []
    const otherPatches: PatchOptions[] = []
    async function inspectPlugins(moduleDirs: Map<string, string>, list: typeof entries, disabled: Set<string>) {
      const packages = new Map<string, string>()
      for (const row of list) {
        if (row.name === 'cordis:group') continue
        const plugin = Object.hasOwn(res.credentialPlugins, row.name) ? res.credentialPlugins[row.name] : undefined
        if (plugin) packages.set(plugin.pkgName, plugin.version)
        else unknownProfile = true
      }
      if (list.some(e => e.name === '@deepseek-ai/dsh-deepseek-auth') &&
        !list.some(e => e.name === '@deepseek-ai/dsh-llm-deepseek-api-key' && e.id && !disabled.has(e.id))) usesUnconnectedAuth = true
      const matches = await Promise.all(Array.from(packages, ([name, version]) => matchesPlugin(moduleDirs, name, version)))
      if (matches.includes(false)) unknownProfile = true
    }
    await inspectPlugins(moduleDirs, entries, disabled)
    const siblings = await readdir(dirname(profile), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    for (const sibling of siblings) {
      if (sibling.name === 'desktop' || sibling.name === 'node_modules') continue
      if (sibling.isSymbolicLink()) { unknownProfile = true; continue }
      if (!sibling.isDirectory()) continue
      const dir = join(dirname(profile), sibling.name)
      try {
        const layer = await bundleLayer(dir, await localFile(join(dir, 'package.json')), installation)
        const userLayer = rows(yaml(await localFile(join(dir, 'cordis.patch.yml'))))
        otherPatches.push(...userLayer)
        const disabled = new Set<string>()
        const effective = flatten(applyPatches([], [...layer.patches, ...userLayer, ...homeLayer]).data, disabled)
        await inspectPlugins(layer.moduleDirs, effective, disabled)
        otherEntries.push(...effective)
        if (!layer.known) unknownProfile = true
      } catch { unknownProfile = true }
    }
    function shared(route: string | undefined, ref: string, existing = true) {
      if ((existing && unknownProfile) || !known || references(homeLayer, ref) || references(otherPatches, ref)) return true
      if (usesUnconnectedAuth && ref === officialKey) return true
      function used(list: typeof entries, desktop: boolean): boolean {
        return list.some(e => {
          if (e.group && Array.isArray(e.config)) return false
          if (desktop && e.name === '@deepseek-ai/dsh-llm-deepseek-api-key' && e.id === plugins.official && route === officialRoute) return false
          if (e.name === '@deepseek-ai/dsh-llm-pi-ai') {
            if (expr(e.config) || expr(e.config?.providers)) return true
            return Object.entries(fields(e.config?.providers ?? {})).some(([id, p]) =>
              !(desktop && e.id === plugins.providers && id === route) &&
              (references(p, ref, 'config') || !fields(p).apiKeyEnv && res.catalog[id]?.env.includes(ref)))
          }
          if (e.name === '@deepseek-ai/dsh-web-deepseek-api' && ref === officialKey &&
            ['search', 'fetch'].some(kind => e.config?.[kind + 'BaseURL'] && !e.config?.[kind + 'ApiKeyEnv'])) return true
          return references(e.config, ref, 'config') || !!res.credentialPlugins[e.name]?.slots?.some(slot =>
            usesCredentialField(e.config, slot.path, slot.fallback, ref))
        })
      }
      return used(entries, true) || used(otherEntries, false)
    }
    function exclusive(route: string, ref: string) {
      return owned(route, ref) && !shared(route, ref)
    }
    function provider(route: string): ProviderView {
      const native = route === officialRoute
      const raw = native ? official.config : fields(routes[route])
      const dynamic = hasExpression(raw)
      const cfg = dynamic ? {} : raw
      const catalog = Object.hasOwn(res.catalog, route) ? res.catalog[route] : undefined
      const baseURL = cfg.baseURL ?? ''
      if (baseURL) endpoint(baseURL)
      const envURL = shell.value ?? process.env.DEEPSEEK_BASE_URL
      const homeURL = envs[2]?.DEEPSEEK_BASE_URL
      const fallback = native ? envURL ?? homeURL ?? res.officialURL : catalog?.baseURLEnv?.length ? '' : catalog?.defaultBaseURL || ''
      let fallbackURL = ''
      try { endpoint(fallback); fallbackURL = fallback } catch { /* An unusable environment value must never reach the renderer. */ }
      const uncertain = dynamic || native && Object.hasOwn(envs[1]!, 'DEEPSEEK_BASE_URL')
      const endpointSource: ProviderView['endpointSource'] = uncertain ? 'unknownEndpoint' : baseURL ? 'configured'
        : !fallbackURL || native && (!shell.inspected || !(envURL || homeURL)) ? 'unknownEndpoint'
        : native && shell.value && shell.value !== process.env.DEEPSEEK_BASE_URL ? 'loginShell'
        : native && envURL ? 'processEndpoint' : native && homeURL ? 'homeEndpoint' : 'catalogEndpoint'
      const models = Array.isArray(cfg.models) ? cfg.models.map(m => String(fields(m).id)) : []
      let efforts: Record<string, string[]> = {}
      if (!uncertain && (native ? official.enabled && !!(baseURL || fallbackURL) : providers.enabled)) {
        try {
          res.schemas[native ? 'official' : 'providers'](structuredClone(native ? cfg : { providers: { [route]: cfg } }))
          efforts = resolver.modelEfforts(route, cfg)
        } catch { /* Unserviceable stored routes stay editable, but cannot become defaults. */ }
      }
      const ref = selectedRef(route)
      const isShared = !!ref && refs.has(ref) && shared(route, ref)
      const detected = ref ? source(ref) : catalog?.env.map(source).find(s => s !== 'none') ?? 'none'
      return { route, dynamic, api: typeof cfg.api === 'string' ? cfg.api : '', baseURL: String(baseURL), fallbackURL: endpointSource === 'unknownEndpoint' ? '' : fallbackURL,
        models, efforts, endpointSource, shared: isShared, source: detected, canClear: !externalStore && !!ref && refs.has(ref) && owned(route, ref) && !isShared,
        keyLocked: externalStore || expr(cfg.apiKeyEnv), maxTokens: typeof cfg.maxTokens === 'number' ? cfg.maxTokens : null }
    }
    const view = { profile, inheritanceUnavailable: !known, protocols: res.protocols, official: provider(officialRoute), providers: Object.keys(routes).map(provider),
      defaults: {
        provider: typeof defaults.config.provider === 'string' ? defaults.config.provider : '',
        model: typeof defaults.config.model === 'string' ? defaults.config.model : '',
        reasoningEffort: typeof defaults.config.reasoningEffort === 'string' ? defaults.config.reasoningEffort : '',
      },
      dynamic: { defaults: hasExpression(defaults.config), providers: dynamicProviders },
      covered: { official: official.blocked, providers: providers.blocked, defaults: defaults.blocked } }
    const versionOf = (profileText: string | undefined, credentialText = secretText) => createHmac('sha256', salt).update(JSON.stringify([
      packageText, bundleRows, profileText, higher, credentialText, projectEnv, homeEnv, shell, process.env.DEEPSEEK_BASE_URL,
    ])).digest('hex')
    return { res, doc, text, secretText, records: store?.records, canAudit: known && !unknownProfile && !externalStore, selectedRef, shared, exclusive, refs, routes, externalStore, official, providers, defaults, versionOf,
      snapshot: { ...view, pending: null, version: versionOf(text) } satisfies ModelSnapshot }
  }

  async function writeSettings(text: string) {
    try {
      await paths()
      await writeFileAtomic(patch, text, { mode: 0o600 })
    } catch { fail('switchSettings') }
  }

  async function persistCredentials(updated: string) {
    await paths()
    const directory = await open(home, constants.O_DIRECTORY | constants.O_NOFOLLOW)
    try {
      const mode = (await directory.stat()).mode & 0o777
      if (mode !== 0o700) await directory.chmod(0o700)
    } finally { await directory.close() }
    await writeFileAtomic(credentials, updated, { mode: 0o600, dirMode: 0o700 })
  }

  type Candidate = { route: string; ref: string }
  async function candidates(): Promise<Candidate[]> {
    const text = await localFile(journal, 0o077)
    if (text === undefined) return []
    const list: unknown = JSON.parse(text)
    check(Array.isArray(list) && list.every(item => typeof item?.route === 'string' && typeof item.ref === 'string' && owned(item.route, item.ref)), 'unavailable')
    return list
  }

  // 只登记引用名。重启后在两把写锁内按当前所有配置核对，才可删除失去使用方的密钥。
  async function recover(state: Awaited<ReturnType<typeof load>>, explicitlyRetired?: string) {
    const list = await candidates()
    const remaining: Candidate[] = []
    let text = state.secretText
    for (const { route, ref } of list) {
      if (!text || !state.refs.has(ref)) continue
      const provider = route === officialRoute ? state.official : state.providers
      if (!state.externalStore && provider.enabled && state.selectedRef(route) === ref) continue
      // 传统引用可能仍供 Harness 启动覆盖使用，旧版留下的回收记录也不能授权删除它。
      if (ref !== explicitlyRetired && !ref.startsWith(scopedPrefix(route))) continue
      if (!state.canAudit) {
        remaining.push({ route, ref })
        continue
      }
      if (state.shared(undefined, ref)) continue
      independent(parseProfileDocument(text), ['refs', ref])
      text = renderRef(text, credentialRef(ref), undefined)
    }
    if (text !== undefined && text !== state.secretText) await persistCredentials(preserveYaml(state.secretText, text))
    if (!remaining.length) await rm(journal, { force: true })
    else if (remaining.length !== list.length) await writeFileAtomic(journal, JSON.stringify(remaining), { mode: 0o600 })
  }
  const read = () => result(async () => {
    const outstanding = tickets.entries().next().value
    if (!outstanding) {
      if (await localFile(journal, 0o077) !== undefined) {
        await lock(manifest, () => lock(credentials, async () => { if (!tickets.size) await recover(await load()) }))
      }
      return (await load()).snapshot
    }
    const [ticket, pending] = outstanding
    return { ...pending.view, pending: { ticket, route: pending.route, step: pending.step } }
  })
  const save = (input: unknown) => result(async () => {
    const supplied = fields(input)
    const settingKey = supplied.key === 'set' || supplied.key === 'separate'
    const request = exact(supplied, ['version', 'change', 'key', ...(settingKey ? ['value'] : [])])
    let value: string | undefined
    if (settingKey) {
      check(typeof request.value === 'string')
      const normalized = normalizeApiKey(request.value)
      check(normalized.ok)
      value = normalized.value
    }
    const change = changeOf(request.change)
    const intent = request.key
    check(intent === 'keep' || intent === 'clear' || intent === 'set' || intent === 'separate')
    return lock(manifest, () => lock(credentials, async () => {
      check(tickets.size === 0, 'stale')
      if ((await candidates()).length) await recover(await load())
      const state = await load()
      const { doc, snapshot, res } = state
      check(request.version === snapshot.version, 'stale')
      const section = change.kind === 'defaults' ? 'defaults' : change.kind === 'official' ? 'official' : 'providers'
      check(!snapshot.inheritanceUnavailable, 'inheritance')
      check(!snapshot.covered[section], 'covered')
      check(section !== 'defaults' || !snapshot.dynamic.defaults)
      check(section !== 'providers' || !snapshot.dynamic.providers)
      const root = state[section]
      const editRoute = section === 'providers'
      const route = 'route' in change ? change.route : officialRoute
      const previous = editRoute ? state.routes[route] : root.config
      const before = fields(previous ?? {})
      if (section !== 'defaults') check(!hasExpression(before))
      const oldRef = state.selectedRef(route)
      let ref = oldRef
      let retire: string | undefined
      const changes: { path: Path; value?: unknown }[] = []
      const relative: Path = editRoute ? ['providers', route] : []
      const put = (key: string, value: unknown, includeUnchanged = false) => {
        if (includeUnchanged || !isDeepStrictEqual(value, before[key])) changes.push({ path: [...relative, key], value })
      }
      if (change.kind === 'defaults') {
        check(intent === 'keep')
        const provider = [snapshot.official, ...snapshot.providers].find(p => p.route === change.provider)
        const levels = provider?.efforts[change.model]
        check(Array.isArray(levels) && (!change.reasoningEffort || levels.includes(change.reasoningEffort)))
        const { kind, ...selection } = change
        if (!isDeepStrictEqual(selection, snapshot.defaults)) {
          // A profile override replaces the inherited selection as one config block.
          for (const [field, value] of Object.entries(selection)) put(field, value || undefined, !root.configPath)
        }
      } else if (change.kind === 'remove') {
        check(previous && intent === 'keep')
        check(snapshot.defaults.provider !== route, 'inUse')
        changes.push({ path: relative })
        if (!state.externalStore && oldRef && state.exclusive(route, oldRef) && state.refs.has(oldRef)) retire = oldRef
      } else {
        const native = change.kind === 'official'
        if (!native) {
          check((change.kind === 'add') === (previous === undefined))
          const catalog = Object.hasOwn(res.catalog, route)
          check((catalog || change.api) && (!change.api || res.protocols.includes(change.api)))
          check(catalog || (change.baseURL && change.models.length))
          check(!change.models.length || !Object.keys(fields(before.modelOverrides ?? {})).length)
          put('api', change.api || undefined)
          const oldModels = Array.isArray(before.models) ? before.models : []
          if (!isDeepStrictEqual(change.models, oldModels.map(m => m.id))) {
            check(snapshot.defaults.provider !== route || (change.models.length ? change.models : (res.catalog[route]?.models ?? [])).includes(snapshot.defaults.model), 'inUse')
            changes.push({ path: [...relative, 'models'], value: change.models.length ? change.models.map(id => oldModels.find(m => m.id === id) ?? { id }) : undefined })
          }
          if (!previous) changes.unshift({ path: relative, value: {} })
        } else put('maxTokens', change.maxTokens ?? undefined)
        const connection = native ? snapshot.official : snapshot.providers.find(p => p.route === route)
        if (intent === 'separate') check(connection?.shared)
        if (intent === 'set') check(!connection?.shared, 'shared')
        if (settingKey && !change.baseURL) check(connection?.endpointSource === 'catalogEndpoint', 'confirmEndpoint')
        const target = change.baseURL || (settingKey ? connection?.fallbackURL : undefined)
        if (settingKey) endpoint(target)
        put('baseURL', target)
        const endpointChanged = (!target && !!before.baseURL) || (target || connection?.fallbackURL) !== (before.baseURL || connection?.fallbackURL)
        if (endpointChanged) check(!Object.keys(fields(before.headers ?? {})).length && !expr(before.apiKeyEnv))
        if (intent !== 'keep' || endpointChanged) check(!state.externalStore && !expr(before.apiKeyEnv), 'covered')
        if (intent === 'clear') {
          check(oldRef && state.refs.has(oldRef))
          check(!state.shared(route, oldRef), 'shared')
          check(state.exclusive(route, oldRef))
        }
        const implicitAuth = native || Object.hasOwn(res.catalog, route) || state.records?.has('llm-pi-ai/' + route)
        if ((endpointChanged && (ref || implicitAuth)) || settingKey && (changes.length > 0 || !ref || !state.exclusive(route, ref))) {
          ref = scopedPrefix(route) + randomBytes(16).toString('hex').toUpperCase()
          check(!state.refs.has(ref) && !state.shared(undefined, ref, false), 'shared')
          put('apiKeyEnv', ref)
          if (oldRef && (oldRef.startsWith(scopedPrefix(route)) || intent === 'clear') && state.exclusive(route, oldRef) && state.refs.has(oldRef)) retire = oldRef
        }
      }

      let nextText = state.text
      if (changes.length) {
        let configPath = root.configPath
        if (!configPath) {
          check(isSeq(doc.contents))
          configPath = [doc.contents.items.length, 'config']
          doc.contents.flow = false
          doc.add(doc.createNode({ id: plugins[section], name: '@deepseek-ai/dsh-' + (section === 'official' ? 'llm-deepseek-api-key' : plugins[section]) }))
          check(coversInherited(root.config, changes.map(edit => edit.path)), 'wholeBlock')
        }
        independent(doc, configPath)
        if (!doc.hasIn(configPath)) doc.setIn(configPath, doc.createNode({}))
        for (const edit of changes) {
          const path = [...configPath, ...edit.path]
          independent(doc, path)
          if (edit.value === undefined) doc.deleteIn(path)
          else {
            const current = doc.getIn(path, true)
            if (isScalar(current) && !current.tag && typeof edit.value !== 'object') current.value = edit.value
            else if (edit.path.at(-1) === 'models' && isSeq(current) && Array.isArray(edit.value)) {
              current.items = edit.value.map(model => current.items.find(item => isMap(item) && item.get('id') === model.id) ?? doc.createNode(model))
            } else doc.setIn(path, doc.createNode(edit.value))
          }
        }
        const config = fields(configPath.reduce<unknown>((node, part) => (node as Fields)[part], rows(doc)))
        // Harness evaluates expressions at launch. Keep dynamic siblings verbatim and validate the static configuration.
        const candidate = editRoute ? { ...config, providers: Object.fromEntries(
          Object.entries(fields(config.providers ?? {})).filter(([, provider]) => !hasExpression(provider)),
        ) } : config
        try {
          res.schemas[section](structuredClone(candidate))
          if (section === 'official') resolver.modelEfforts(officialRoute, config)
          if (editRoute && change.kind !== 'remove') resolver.modelEfforts(route, fields(fields(config.providers)[route]))
        }
        catch { fail() }
        nextText = preserveYaml(state.text, String(doc))
      }
      if (intent === 'keep' && !retire) {
        if (nextText !== undefined && nextText !== state.text) await writeSettings(nextText)
        return { ticket: null }
      }
      const ticket = randomUUID()
      const step = settingKey ? 'writeKey' : nextText !== state.text ? 'switchSettings' : 'clearKey'
      tickets.set(ticket, { route, step, staged: settingKey && ref !== oldRef, view: snapshot, value, nextText, version: snapshot.version, ref: ref ?? retire!, intent: intent === 'set' || intent === 'separate' ? 'set' : 'clear', ...(retire ? { retire } : {}) })
      return { ticket }
    }))
  })
  const key = (input: unknown) => result(async () => {
    const request = exact(input, ['ticket'])
    check(typeof request.ticket === 'string')
    const ticket = request.ticket
    const now = Date.now()
    for (const [id, until] of completed) if (until <= now) completed.delete(id)
    if (completed.has(ticket)) return null
    const pending = tickets.get(ticket)
    check(pending, 'stale')
    return lock(manifest, () => lock(credentials, async () => {
      if (completed.has(ticket)) return null
      check(tickets.get(ticket) === pending, 'stale')
      const state = await load()
      if (state.snapshot.version !== pending.version) { tickets.delete(ticket); await recover(state); fail('stale') }
      const value = pending.value
      const stagedByTicket = pending.staged && pending.step !== 'writeKey'
      if (state.externalStore || state.shared(pending.route, pending.ref, !stagedByTicket && state.refs.has(pending.ref))) {
        tickets.delete(ticket)
        await recover(state)
        fail(state.externalStore ? 'covered' : 'shared')
      }
      let text = state.secretText
      if (text) {
        const doc = parseProfileDocument(text)
        independent(doc, ['refs', pending.ref])
        if (pending.retire) independent(doc, ['refs', pending.retire])
      }
      if (pending.staged || pending.retire) {
        const list = await candidates()
        const refs = [pending.staged && pending.ref, pending.retire].filter((ref): ref is string => !!ref)
        const additions = refs.filter(ref => !list.some(item => item.ref === ref)).map(ref => ({ route: pending.route, ref }))
        if (additions.length) await writeFileAtomic(journal, JSON.stringify([...list, ...additions]), { mode: 0o600 })
      }
      if (pending.step === 'writeKey') {
        check(value !== undefined)
        const updated = preserveYaml(text, renderRef(text, credentialRef(pending.ref), value))
        if (text !== updated) {
          await persistCredentials(updated)
          text = updated
          pending.version = state.versionOf(state.text, text)
        }
        pending.value = undefined
        pending.step = pending.nextText !== state.text ? 'switchSettings' : 'removeOldKey'
      }
      if (pending.step === 'switchSettings') {
        check(pending.nextText !== undefined)
        await writeSettings(pending.nextText)
        pending.step = 'removeOldKey'
        pending.version = state.versionOf(pending.nextText, text)
      }
      if (pending.intent === 'clear' && !pending.retire) {
        const current = pending.step === 'clearKey' ? state : await load()
        check(current.snapshot.version === pending.version && !current.externalStore && current.exclusive(pending.route, pending.ref))
        if (current.refs.has(pending.ref)) {
          const cleaned = renderRef(current.secretText, credentialRef(pending.ref), undefined)
          await persistCredentials(preserveYaml(current.secretText, cleaned))
        }
      }
      if (pending.retire || pending.staged) await recover(await load(), pending.intent === 'clear' ? pending.retire : undefined)
      completed.set(ticket, Date.now() + 5 * 60_000)
      tickets.delete(ticket)
      return null
    })).catch(error => {
      if (tickets.get(ticket) === pending) fail(pending.step)
      throw error
    })
  })
  async function installed() {
    const files = await Promise.all([credentials, manifest, patch, homePatch, profileEnv, homeEnvFile].map(path =>
      lstat(path).then(info => info.isFile(), () => false)))
    return files.some(Boolean) || Boolean(await installedRuntime().catch(() => undefined))
  }
  /**
   * 模型配置能不能在这里改：应用在，或者配置自己带齐了要用的文件。应用删了、只剩旧配置时不显示那一栏。
   * 应用在却读不了的照样显示，好让人看到原因。
   */
  async function editable() {
    try { if (await installedRuntime()) return true }
    catch { return true }
    try {
      await paths()
      const { known, patches } = await bundleLayer(profile, await localFile(manifest), undefined)
      return known && patches.length > 0
    } catch { return false }
  }
  return { installed, editable, read, save, key } satisfies ModelSettingsBridge & { installed(): Promise<boolean>; editable(): Promise<boolean> }
}
