import { closeSync, constants, copyFileSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile, realpath } from 'node:fs/promises'
import { isHomeGrant, matchesCodexHome, matchesPinnedCodexHome, pinCodexHome, pinCodexHomeAsync, type CodexHomeGrant } from './codex-home-grant.ts'
import { dailyFocus } from '../shared/daily-plan.ts'
import { revokedCodexSession as sessionInCodexHomes } from '../shared/codex-records.ts'
import {
  STOPPED_RESET_NOTICE_BODY, stoppedNoticeBody, stoppedReasonText, type StoppedInfo, type StoppedReason,
} from '../shared/failure-text.ts'
import {
  addFailedSession, attentionLimit, attentionRecord, physicalIdentity, attentionSources, limitFailedSessions, nativeLabels, sessionSource, shortSessionId,
  type FailedSessions, type NativeKind, type OpenSession, type SessionAttentionReport, type SessionCompletionReport, type SessionFocus,
} from '../shared/native-decision.ts'
import { quotaAlertKeys, usageStale, type UsageReport } from '../shared/usage-alerts.ts'
import { compareLatestOrder, compareWaitingOrder } from '../shared/waiting-order.ts'
import { usageNotification } from './usage-alerts.ts'
import { showNotice } from './notice.ts'
import type { Waiting } from './reminders.ts'
import type { CodexBarProblem } from './codexbar-recovery.ts'
import { floatSupported } from './float-work.ts'
import { sessionDecisionExpired, sessionDecisionLifetime } from '../shared/chat-decision.ts'
import { randomUUID } from 'node:crypto'
import { codexHomeCandidates, PRINT_FLUSH_MS, type ListedLog } from './generation-monitor.ts'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import type { AutoloopCard, ExplainKeySource, ExplainSettings, LocalMonitorSettings, MonitorOption, MonitorSwitch } from './ipc.ts'
import { normalizeProject, realProject } from './explain.ts'
import { isExplainSensitive, redactExplainText } from './explain-sensitive.ts'
import { app, dialog, ipcMain, Menu, nativeImage, Notification, screen, Tray } from 'electron'

export type TraySource = SessionAttentionReport['source']
export type TrayIssue = Omit<SessionAttentionReport, 'recordContent'> & { contentDigest?: string; recordRevision?: number }
export type TrayHealth = Record<TraySource, 'ok' | 'missing' | 'error' | 'unchecked'>
const QUOTA_RESET_TOLERANCE_MS = 30 * 60_000
const names: Record<TraySource, string> = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude Code' }

function issueKey(issue: TrayIssue) {
  const location = attentionRecord(issue.issueId)
  if (location) return JSON.stringify([issue.sessionId, physicalIdentity(location.identity), location.position,
    issue.timeRecorded === false ? null : issue.at, issue.contentDigest ?? issue.question])
  return issue.issueId ? `${issue.sessionId}\u0000${issue.issueId}` : `${issue.sessionId}\u0000${issue.stepId ?? ''}\u0000${issue.kind}\u0000${issue.at}`
}

function notificationKeys(issue: TrayIssue) {
  // 同一版中的补时和回执沿用卡号。重读后再按原位置、记录时间和内容匹配。
  const keys = [issueKey(issue)]
  if (issue.recordRevision !== undefined) keys.push(JSON.stringify([issue.sessionId, issue.issueId, issue.recordRevision]))
  return keys
}

const switches: readonly MonitorSwitch[] = ['error', 'approval', 'keepInTray', 'codex', 'claude', 'antigravity']
const isSwitch = (key: unknown): key is MonitorSwitch => switches.some(value => value === key)
/** 渲染层只上报最近 10 分钟的完成记录，留得再久就没有用了。 */
const COMPLETION_MEMORY_MS = 3_600_000
const optionNames: readonly MonitorOption[] = ['quota', 'done', 'openAtLogin', 'float']
const isOption = (name: unknown): name is MonitorOption => optionNames.some(value => value === name)

/** float 只在关掉时才记，没有就是开着。 */
type StoredOptions = { quota: boolean; done: boolean; float?: false }

function readOpenAtLogin(): 'on' | 'off' | 'needs-approval' {
  try {
    const login = app.getLoginItemSettings()
    if (login.status === 'enabled') return 'on'
    if (login.status === 'requires-approval') return 'needs-approval'
    if (login.status !== undefined) return 'off'
    return login.openAtLogin ? 'on' : 'off'
  } catch {
    return 'off'
  }
}

function localMonth() {
  const now = new Date()
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
}

type Reservation = { id: string; at: number; tokens: number }
type StoredExplain = ExplainSettings & { pending?: Reservation[] }

function readExplainSettings(value: StoredExplain): StoredExplain {
  if (typeof value?.enabled !== 'boolean' || !Array.isArray(value.projects) ||
    !Number.isSafeInteger(value.monthLimit) || value.monthLimit < 0 ||
    !Number.isSafeInteger(value.monthTokens) || value.monthTokens < 0 ||
    typeof value.month !== 'string' || !/^\d{4}-(?:0[1-9]|1[0-2])$/u.test(value.month)) throw new Error('解读设置损坏')
  const { pending } = value
  if (pending !== undefined && (!Array.isArray(pending) || !pending.every(item => item && typeof item.id === 'string' && item.id &&
    Number.isSafeInteger(item.at) && item.at >= 0 && Number.isSafeInteger(item.tokens) && item.tokens > 0) ||
    new Set(pending.map(item => item.id)).size !== pending.length)) throw new Error('解读预留损坏')
  const words = value.sensitiveWords === undefined ? [] : value.sensitiveWords
  if (!Array.isArray(words) || !words.every(word => typeof word === 'string' && word.trim())) throw new Error('解读敏感词设置损坏')
  const projects = value.projects.map(cwd => {
    const path = normalizeProject(cwd)
    if (!path) throw new Error('解读项目路径无效')
    return path
  })
  return { ...(pending?.length && {pending}), enabled: value.enabled, projects: [...new Set(projects)], sensitiveWords: words.map(word => word.trim()),
    month: value.month, monthLimit: value.monthLimit, monthTokens: value.monthTokens }
}

function backupSettings(path: string) {
  copyFileSync(path, path + '.broken-' + Date.now(), constants.COPYFILE_EXCL)
}

function writeSettingsText(path: string, text: string, backup = false) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = path + '.' + randomUUID()
  const file = openSync(temporary, 'wx', 0o600)
  try {
    try { writeFileSync(file, text) } finally { closeSync(file) }
    if (backup) backupSettings(path)
    renameSync(temporary, path)
  } finally { rmSync(temporary, { force: true }) }
}

/** 先写到旁边再换上：写到一半断了不丢旧的，原来是链接也不会写到别的文件里。 */
export function writeSettings(path: string, data: unknown, backup = false) {
  writeSettingsText(path, JSON.stringify(data), backup)
}

// 网络卷的单次探测到期后跳过，已提交给系统的读取即使晚到也不能补写授权。
async function probeHome<T>(read: (checkAccess: () => void) => Promise<T>): Promise<T | undefined> {
  const timeout = Promise.withResolvers<undefined>()
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort(); timeout.resolve(undefined) }, 3_000)
  try { return await Promise.race([read(() => controller.signal.throwIfAborted()), timeout.promise]) }
  catch { return undefined }
  finally { clearTimeout(timer) }
}

export function registerMonitorSettings(allowed: (event: Electron.IpcMainInvokeEvent) => boolean, tray: () => MonitorTray | undefined,
  rootsChanged: (revoked: readonly string[], added?: readonly string[]) => void, onSwitch?: (key: MonitorSwitch, on: boolean) => void, onFloat?: (on: boolean) => void) {
  const path = join(app.getPath('userData'), 'monitor-settings.json')
  const optionsPath = join(app.getPath('userData'), 'monitor-options.json')
  const rootsPath = join(app.getPath('userData'), 'monitor-codex-homes.json')
  const home = homedir()
  const candidatePaths = () => readFile(join(home, '.codex', 'config.toml'), 'utf8')
    .catch(() => undefined).then(config => codexHomeCandidates(home, process.env, config))
  const primaryPath = (primary: string) => realpath(primary).catch(() => primary)
  let disabled: MonitorSwitch[] = []
  const explainPath = join(app.getPath('userData'), 'monitor-explain.json')
  const sourcePath = join(app.getPath('userData'), 'openai-key-source')
  let legacyKeySource: ExplainKeySource | undefined
  function readKeySource(): ExplainKeySource | undefined {
    try {
      const source = readFileSync(sourcePath, 'utf8')
      if (source === 'own' || source === 'harness') return source
      throw new Error('解读密钥来源无效')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    if (legacyKeySource) writeSettingsText(sourcePath, legacyKeySource)
    return legacyKeySource
  }
  function writeExplainFile(data: StoredExplain, backup = false) {
    // 先保全旧来源，再改写解读设置。写入失败时保留旧字段，供下次重试。
    if (legacyKeySource) readKeySource()
    writeSettings(explainPath, data, backup)
    legacyKeySource = undefined
  }
  let explain: StoredExplain | undefined
  let migrateExplain: (() => void) | undefined
  let aliases = new Map<string, string>()
  let explainDamaged = false
  let settingsFileDamaged = false
  let legacy: string[] | undefined
  function saveExplain(next: StoredExplain, nextAliases = aliases) {
    migrateExplain?.()
    writeExplainFile({ ...next, ...(nextAliases.size && { aliases: Object.fromEntries(nextAliases) }) }, explainDamaged)
    explain = next
    aliases = nextAliases
    explainDamaged = false
  }
  function decodeExplain(saved: StoredExplain & {aliases?: unknown}) {
    const next = readExplainSettings(saved)
    const nextAliases = new Map<string, string>()
    if (saved.aliases !== undefined) {
      if (!saved.aliases || typeof saved.aliases !== 'object' || Array.isArray(saved.aliases)) throw new Error('解读项目别名损坏')
      for (const [alias, target] of Object.entries(saved.aliases)) {
        if (normalizeProject(alias) !== alias || typeof target !== 'string' || !next.projects.includes(target)) throw new Error('解读项目别名损坏')
        nextAliases.set(alias, target)
      }
    }
    return { next, nextAliases }
  }
  function loadExplain(saved: StoredExplain & {aliases?: unknown}) {
    const decoded = decodeExplain(saved)
    aliases = decoded.nextAliases
    explain = decoded.next
    explainDamaged = false
  }
  const readSidecar = () => JSON.parse(readFileSync(explainPath, 'utf8'))
  try {
    const saved = readSidecar()
    if (saved?.keySource !== undefined) {
      if (saved.keySource === 'own' || saved.keySource === 'harness') legacyKeySource = saved.keySource
      else if (!readKeySource()) throw new Error('解读密钥来源无效')
    }
    loadExplain(saved)
  } catch (error) {
    explainDamaged = (error as NodeJS.ErrnoException).code !== 'ENOENT'
  }
  if (legacyKeySource) {
    try {
      if (explain) saveExplain(explain)
      else readKeySource()
    } catch { /* 下次读取来源或保存解读设置时重试。 */ }
  }
  try {
    const saved = JSON.parse(readFileSync(path, 'utf8'))
    const switches: unknown = Array.isArray(saved) ? saved : saved?.disabled
    if (!Array.isArray(switches) || !switches.every(isSwitch)) throw new Error('Invalid monitor settings')
    if (saved.explain !== undefined) {
      disabled = switches
      const {next, nextAliases} = decodeExplain(saved.explain)
      // 先拆出预览版解读设置，再恢复旧版能读取的开关数组。中途退出可以接着拆。
      migrateExplain = () => {
        if (!explain) {
          // 先保全损坏的独立文件，恢复值通过读回核对后才允许改写旧文件。
          if (explainDamaged) {
            backupSettings(explainPath)
            explainDamaged = false
          }
          const recovered = { ...next, ...(nextAliases.size && {aliases: Object.fromEntries(nextAliases)}) }
          writeExplainFile(recovered)
          const verified = readSidecar()
          if (JSON.stringify(verified) !== JSON.stringify(recovered)) throw new Error('解读设置恢复核对失败')
          loadExplain(verified)
        } else loadExplain(readSidecar())
        writeSettings(path, disabled)
        migrateExplain = undefined
        settingsFileDamaged = false
      }
      migrateExplain()
    } else if (!Array.isArray(saved)) {
      if (!Array.isArray(saved.extraHomes) || !saved.extraHomes.every((root: unknown) => typeof root === 'string' && isAbsolute(root))) throw new Error('Invalid Codex homes')
      legacy = saved.extraHomes
    }
    disabled = switches
  } catch (error) { settingsFileDamaged = (error as NodeJS.ErrnoException).code !== 'ENOENT' }

  // 首次启动按老用户的 approval 状态初始化额度提醒，此后两者互不影响。
  let options: StoredOptions = { quota: !disabled.includes('approval'), done: false }
  let optionsDamaged = false
  try {
    const saved: unknown = JSON.parse(readFileSync(optionsPath, 'utf8'))
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)
      || typeof (saved as Record<string, unknown>).quota !== 'boolean'
      || typeof (saved as Record<string, unknown>).done !== 'boolean') throw new Error('Invalid monitor options')
    options = { quota: (saved as StoredOptions).quota, done: (saved as StoredOptions).done, ...((saved as StoredOptions).float === false && { float: false }) }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      try { writeSettings(optionsPath, options) } catch { /* 写失败不影响启动和当次运行。 */ }
    } else optionsDamaged = true
  }

  let homes: CodexHomeGrant[] = []
  let homesDamaged = false
  let homesPending = false
  // 先写授权文件，再拆分旧开关设置，中断后可以继续迁移。
  function migrateSwitches() {
    if (!legacy) return
    writeSettings(path, disabled)
    legacy = undefined
  }
  function loadCodexHomes() {
    try {
      const saved: unknown = JSON.parse(readFileSync(rootsPath, 'utf8'))
      if (!Array.isArray(saved) || !saved.every(isHomeGrant)) throw new Error('Invalid Codex grants')
      homes = saved
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') homesDamaged = true
      else discoverHomes()
    }
  }

  // 首次启动（还没有授权清单）时在创建窗口前同步找默认目录，只发生一次；托盘首轮扫描对它们只建静默基线。
  function discoverHomes() {
    let config: string | undefined
    try { config = readFileSync(join(home, '.codex', 'config.toml'), 'utf8') } catch { /* 配置可选。 */ }
    const [primary, ...candidates] = codexHomeCandidates(home, process.env, config)
    let canonical = primary
    try { canonical = realpathSync(primary!) } catch { /* 主目录不存在时按原路径比较。 */ }
    // 只有路径的旧记录保留在设置中，等用户重新选择。
    const initial = legacy ? legacy.map(path => ({ path, sessions: join(path, 'sessions'), identity: '' }))
      : candidates.flatMap(path => { try { return [pinCodexHome(path)] } catch { return [] } })
    homes = [...new Map(initial.filter(grant => grant.path !== canonical).map(grant => [grant.path, grant])).values()]
    if (homes.length || legacy) {
      try { writeSettings(rootsPath, homes) } catch { homesPending = true }
    }
  }

  async function refreshCodexHomes(active: () => boolean) {
    {
      for (const saved of homes) {
        if (!active()) return
        if (!saved.identity || !homes.includes(saved)) continue
        const current = await probeHome(check => pinCodexHomeAsync(saved.path, check))
        if (!active()) return
        if (!current?.volume || !matchesPinnedCodexHome(current, saved) || !homes.includes(saved) ||
            (current.identity === saved.identity && current.volume === saved.volume)) continue
        const next = homes.map(grant => grant === saved ? current : grant)
        try { writeSettings(rootsPath, next) } catch { continue }
        homes = next
        rootsChanged([])
      }
    }
    if (active() && !homesDamaged && !homesPending) {
      try { migrateSwitches() } catch { /* 下次保存或启动时重试。 */ }
    }
  }
  function saveSettings(nextDisabled: MonitorSwitch[]) {
    if (legacy && (homesPending || homesDamaged)) {
      const unverified = legacy.map(path => ({ path, sessions: join(path, 'sessions'), identity: '' }))
      writeSettings(rootsPath, unverified, homesDamaged)
      homes = unverified
      homesDamaged = homesPending = false
    }
    writeSettings(path, nextDisabled, settingsFileDamaged)
    disabled = nextDisabled
    legacy = undefined
    settingsFileDamaged = false
  }
  function currentExplain(): StoredExplain {
    const month = localMonth()
    if (!explain) return { enabled: false, projects: [], sensitiveWords: [], monthTokens: 0, monthLimit: 2_000_000, month }
    if (explain.month < month) {
      const {pending: _pending, ...current} = explain
      saveExplain({ ...current, month, monthTokens: 0 })
    }
    return explain
  }
  /** 只在启动时认一次，和有没有建浮标一致；没建成的由 dropFloat 去掉。 */
  let withFloat = floatSupported(home)
  function effectiveExplain(): ExplainSettings {
    const {pending, ...current} = currentExplain()
    current.monthTokens += pending?.reduce((total, item) => total + item.tokens, 0) ?? 0
    return current
  }
  const snapshot = async (): Promise<LocalMonitorSettings> => {
    const checked = homes
    const valid = await Promise.all(checked.map(grant => probeHome(check => matchesCodexHome(grant, check))))
    if (checked !== homes) return snapshot()
    const invalid = checked.filter((_, index) => !valid[index]).map(grant => grant.path)
    return { version: app.getVersion(), disabled, options: { quota: options.quota, done: options.done, openAtLogin: readOpenAtLogin(), ...(withFloat && { float: options.float !== false }) }, explain: effectiveExplain(), extraCodexHomes: homes.map(grant => grant.path),
      ...(invalid.length && { invalidCodexHomes: invalid }), ...((settingsFileDamaged || explainDamaged || homesDamaged || homesPending || legacy || optionsDamaged) && { settingsFileDamaged: true }) }
  }
  function saveOption(name: 'quota' | 'done' | 'float', enabled: boolean) {
    const { float, ...rest } = options
    const next: StoredOptions = name === 'float' ? { ...rest, ...(!enabled && { float: false }) } : { ...options, [name]: enabled }
    writeSettings(optionsPath, next, optionsDamaged)
    options = next
    optionsDamaged = false
    tray()?.applySettings(disabled, options)
    if (name === 'float') onFloat?.(enabled)
  }
  function saveHomes(next: CodexHomeGrant[], revoked: string[], added?: string) {
    writeSettings(rootsPath, next, homesDamaged)
    homes = next
    homesDamaged = false
    homesPending = false
    rootsChanged(revoked, added ? [added] : [])
    migrateSwitches()
    return snapshot()
  }
  ipcMain.handle('monitor:settings', async (event, ...args: unknown[]) => {
    if (!allowed(event)) throw new Error('Unauthorized monitor settings request')
    if (!args.length) return snapshot()
    migrateExplain?.()
    const [key, value] = args
    if (key === 'setExplain' && args.length === 2 && typeof value === 'boolean') {
      saveExplain({ ...currentExplain(), enabled: value })
      return snapshot()
    }
    if ((key === 'addExplainProject' || key === 'removeExplainProject') && args.length === 2) {
      const path = normalizeProject(value)
      if (!path || typeof value !== 'string') {
        if (key === 'addExplainProject') return { ok: false, reason: 'project' }
        throw new Error('解读项目路径无效')
      }
      const current = currentExplain()
      if (key === 'addExplainProject') {
        const real = realProject(value)
        if (!real) return { ok: false, reason: 'project' }
        if ([value, path, real].some(dir => isExplainSensitive(dir, current.sensitiveWords))) return { ok: false, reason: 'sensitive' }
        const nextAliases = new Map(aliases)
        nextAliases.delete(path)
        if (real !== path) nextAliases.set(path, real)
        saveExplain({ ...current, projects: [...new Set([...current.projects, real])] }, nextAliases)
      } else {
        saveExplain({ ...current, projects: current.projects.filter(p => p !== path) },
          new Map([...aliases].filter(([alias, target]) => alias !== path && target !== path)))
      }
      return snapshot()
    }
    if ((key === 'addExplainWord' || key === 'removeExplainWord') && args.length === 2) {
      if (typeof value !== 'string' || !value.trim()) throw new Error('解读敏感词不能为空')
      const word = value.trim()
      const current = currentExplain()
      const sensitiveWords = current.sensitiveWords.filter(item => item.toLowerCase() !== word.toLowerCase())
      if (key === 'addExplainWord') {
        if (sensitiveWords.length < current.sensitiveWords.length) return snapshot()
        sensitiveWords.push(word)
      } else if (sensitiveWords.length === current.sensitiveWords.length) return snapshot()
      saveExplain({ ...current, sensitiveWords })
      return snapshot()
    }
    if (key === 'addCodexHome' && args.length === 1) {
      return dialog.showOpenDialog({ properties: ['openDirectory', 'showHiddenFiles'], title: '选择含 sessions 的 Codex 记录目录' })
        .then(async ({ canceled, filePaths }) => {
          if (!allowed(event)) throw new Error('Unauthorized monitor settings request')
          if (canceled || !filePaths[0]) return snapshot()
          const grant = await pinCodexHomeAsync(filePaths[0])
          const [primary] = await candidatePaths()
          const canonicalPrimary = await primaryPath(primary!)
          if (!allowed(event)) throw new Error('Unauthorized monitor settings request')
          if (grant.path === canonicalPrimary) return snapshot()
          const old = homes.find(item => item.path === grant.path)
          if (old && !homesPending && matchesPinnedCodexHome(grant, old)) {
            if (grant.identity === old.identity && (!grant.volume || grant.volume === old.volume)) return snapshot()
            return saveHomes(homes.map(item => item === old ? grant : item), [])
          }
          return saveHomes([...homes.filter(item => item !== old), grant], old ? [old.path] : [], grant.path)
        })
    }
    if (key === 'removeCodexHome' && args.length === 2 && typeof value === 'string') {
      return homes.some(grant => grant.path === value) ? saveHomes(homes.filter(grant => grant.path !== value), [value]) : snapshot()
    }
    if (key === 'setOption') {
      const enabled = args[2]
      if (args.length !== 3 || !isOption(value) || typeof enabled !== 'boolean') throw new Error('Invalid monitor option')
      if (value === 'openAtLogin') {
        app.setLoginItemSettings({ openAtLogin: enabled })
        return snapshot()
      }
      saveOption(value, enabled)
      return snapshot()
    }
    if (args.length !== 2 || !isSwitch(key) || typeof value !== 'boolean') throw new Error('Invalid monitor switch')
    const next = disabled.filter(item => item !== key)
    if (!value) next.push(key)
    saveSettings(next)
    onSwitch?.(key, value)
    tray()?.applySettings(disabled, options)
    return snapshot()
  })
  return {
    get disabled() { return disabled },
    get options() { return options },
    get float() { return options.float !== false && withFloat },
    setFloat: (on: boolean) => saveOption('float', on),
    /** 这次运行没有浮标可开；存着的选择不改，下次打开应用再试。 */
    dropFloat() { withFloat = false },
    loadCodexHomes, refreshCodexHomes,
    get extraCodexHomes() { return homesPending ? [] : homes },
    currentExplain: effectiveExplain,
    projectAliases: () => aliases,
    get keySource() { return readKeySource() },
    setKeySource(keySource: ExplainKeySource) {
      writeSettingsText(sourcePath, keySource)
    },
    reserveExplain(tokens: number) {
      const current = currentExplain()
      const item = { id: randomUUID(), at: Date.now(), tokens }
      saveExplain({ ...current, pending: [...(current.pending ?? []), item] })
      return item.id
    },
    settleExplain(id: string, tokens: number) {
      const { pending = [], ...current } = currentExplain()
      const remaining = pending.filter(item => item.id !== id)
      // 已知的实际用量立即生效。落盘失败后，磁盘仍有原预留，下次保存时补写结算。
      explain = { ...current, monthTokens: current.monthTokens + tokens, ...(remaining.length && {pending: remaining}) }
      saveExplain(explain)
    },
  }
}

type DiscoveredLogs = ReadonlyMap<string, { product: string; rewrites?: object }>
const epochs = new WeakMap<object, number>()
let lastEpoch = 0

function recordEpoch(generation: object) {
  const previous = epochs.get(generation)
  if (previous !== undefined) return previous
  epochs.set(generation, ++lastEpoch)
  return lastEpoch
}

function discoveredSource(sessionId: unknown, discovered: DiscoveredLogs): TraySource | undefined {
  if (typeof sessionId !== 'string' || sessionId.length > 4096) return
  const split = sessionId.indexOf(':')
  const product = sessionId.slice(0, split)
  if (split < 1 || discovered.get(sessionId.slice(split + 1))?.product !== product) return
  return sessionSource(sessionId)
}

export function validateFailedSessionIds(value: unknown, discovered: DiscoveredLogs, failedInspections: ReadonlySet<string>) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const raw = value as Record<string, unknown>
  const groups: FailedSessions = { codex: [], claude: [], antigravity: [] }
  for (const source of attentionSources) {
    const group = raw[source]
    if (group !== 'overflow' && !Array.isArray(group)) return
    groups[source] = group === 'overflow' || group.length > attentionLimit ? 'overflow' : group
  }
  limitFailedSessions(groups)
  for (const source of attentionSources) {
    const group = groups[source]
    if (group !== 'overflow') groups[source] = group.filter(id => discoveredSource(id, discovered) === source)
  }
  // 检查失败的路径由扫描器提供，只用于保留旧卡，不授予读取权限。
  for (const id of failedInspections) addFailedSession(groups, id)
  limitFailedSessions(groups)
  const ids = new Set<string>()
  const unavailable = new Set<TraySource>()
  for (const source of attentionSources) {
    const group = groups[source]
    if (group === 'overflow') unavailable.add(source)
    else for (const id of group) ids.add(id)
  }
  return { ids, unavailable }
}

function truncate(text: string, limit: number): string {
  const chars = Array.from(text)
  return chars.length > limit ? chars.slice(0, limit - 1).join('') + '…' : text
}

const STOPPED_REASONS: readonly StoppedReason[] = ['quota', 'signed-out', 'offline', 'error']
const STOPPED_RESET_MAX_WINDOW_MS = 48 * 3_600_000

function validateStopped(value: unknown, at: number): { ok: true; value?: StoppedInfo } | { ok: false } {
  if (value === undefined) return { ok: true }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false }
  const raw = value as Record<string, unknown>
  const keys = Object.keys(raw)
  if (keys.length === 0 || keys.length > 2 || !keys.every(key => key === 'reason' || key === 'resetsAt')) return { ok: false }
  const { reason, resetsAt } = raw
  if (typeof reason !== 'string' || !STOPPED_REASONS.includes(reason as StoppedReason)) return { ok: false }
  if (resetsAt !== undefined) {
    if (reason !== 'quota' || typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return { ok: false }
    if (at <= 0 || resetsAt <= at || resetsAt > at + STOPPED_RESET_MAX_WINDOW_MS) return { ok: false }
  }
  return { ok: true, value: { reason: reason as StoppedReason, ...(resetsAt !== undefined && { resetsAt }) } }
}

function menuLabel(issue: TrayIssue, ordinal: number, suffix = ''): string {
  const source = names[issue.source]
  const subject = issue.nativeKind ? issue.question || nativeLabels[issue.nativeKind]
    : issue.stopped ? `没做完，停下了：${stoppedReasonText(issue.stopped)}`
    : issue.summary ? `${issue.kind === 'approval' ? '等你处理' : '出错'}：${issue.summary}`
    : (issue.kind === 'approval' ? '等你处理 ' : '出错 ') + ordinal
  const limit = 40 - suffix.length
  const projectLimit = limit - source.length - 6 - Math.min(10, Array.from(subject).length)
  return truncate([source, issue.project && truncate(issue.project, Math.max(1, projectLimit)), subject].filter(Boolean).join(' · '), limit) + suffix
}

function uniqueMenuItems(items: { label: string; suffix: string; click: () => void }[], reserved: string[]) {
  const used = new Set(reserved)
  const duplicates = new Set<string>()
  for (const { label } of items) {
    if (used.has(label)) duplicates.add(label)
    used.add(label)
  }
  let serial = 0
  return items.map(({ label, suffix, click }) => {
    if (duplicates.has(label)) {
      const base = label.slice(0, label.length - suffix.length)
      do {
        serial++
        const numbered = suffix + ' · #' + serial
        label = truncate(base, 40 - numbered.length) + numbered
      } while (used.has(label))
      used.add(label)
    }
    return { label, click }
  })
}

/** 按本次发现的日志核对渲染层上报的卡片。 */
export function validateTrayIssues(value: unknown, discovered: DiscoveredLogs): TrayIssue[] | undefined {
  if (!Array.isArray(value) || value.length > attentionLimit) return
  const issues: TrayIssue[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object') continue
    const { sessionId, stepId, issueId, source, nativeKind, stopped, question, summary, contentDigest, kind, at, timeRecorded, project } = item as Record<string, unknown>
    if (summary !== undefined && (typeof summary !== 'string' || summary.length > 120 || Array.from(summary).length > 60)) return
    if (typeof sessionId !== 'string' || discoveredSource(sessionId, discovered) !== source || typeof at !== 'number' || !Number.isFinite(at)
      || (source !== 'codex' && source !== 'antigravity' && source !== 'claude') || (kind !== 'error' && kind !== 'approval')
      || (contentDigest !== undefined && (typeof contentDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(contentDigest)))
      || (timeRecorded !== undefined && typeof timeRecorded !== 'boolean')
      || typeof project !== 'string' || project.length > 80 || Array.from(project).length > 40
      || (stepId !== undefined && (typeof stepId !== 'string' || stepId.length > 8192))
      || (issueId !== undefined && (typeof issueId !== 'string' || issueId.length > 8192))) continue
    if (nativeKind !== undefined && (kind !== 'approval' || typeof nativeKind !== 'string' || !Object.hasOwn(nativeLabels, nativeKind) ||
      typeof issueId !== 'string' || !issueId.startsWith('approval:') || typeof question !== 'string' || question.length > 120 || Array.from(question).length > 60)) continue
    const checkedStopped = validateStopped(stopped, timeRecorded === false ? 0 : at)
    if (!checkedStopped.ok || (checkedStopped.value && (kind !== 'approval' || nativeKind !== undefined))) continue
    const log = discovered.get(sessionId.slice(sessionId.indexOf(':') + 1))
    const generation = log?.rewrites
    const cleanSummary = typeof summary === 'string' ? Array.from(redactExplainText(summary.replace(/\p{Cc}/gu, ' ').trim())).slice(0, 60).join('') : ''
    issues.push({ sessionId, project: project.replace(/\p{Cc}/gu, '').trim(),
      ...(generation && typeof issueId === 'string' && attentionRecord(issueId) && { recordRevision: recordEpoch(generation) }),
      ...(typeof contentDigest === 'string' && { contentDigest }),
      ...(nativeKind && { nativeKind: nativeKind as NativeKind, question: (question as string).replace(/\p{Cc}/gu, ' ').trim() }),
      ...(checkedStopped.value && { stopped: checkedStopped.value }),
      ...(!nativeKind && cleanSummary && { summary: cleanSummary }),
      source, kind, at, ...(timeRecorded === false && { timeRecorded }), ...(typeof stepId === 'string' ? { stepId } : {}), ...(typeof issueId === 'string' ? { issueId } : {}) })
  }
  return issues
}

const dismissedKey = (sessionId: string, issueId: string | undefined) => JSON.stringify([sessionId, issueId])
/** 核验渲染层上报的「不用处理」卡号。 */
export function validateDismissed(value: unknown): Set<string> | undefined {
  if (!Array.isArray(value) || value.length > attentionLimit) return
  return new Set(value.flatMap(item => Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string' ? [dismissedKey(item[0], item[1])] : []))
}

/** 核验渲染层上报的会话完成记录。 */
export function validateCompletions(value: unknown, discovered: DiscoveredLogs, now = Date.now()): SessionCompletionReport[] | undefined {
  if (!Array.isArray(value) || value.length > 50) return
  return value.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const { sessionId, source, project, at, stopped } = item as Record<string, unknown>
    if (typeof sessionId !== 'string' || discoveredSource(sessionId, discovered) !== source
      || (source !== 'codex' && source !== 'antigravity' && source !== 'claude')
      || typeof project !== 'string' || project.length > 80 || Array.from(project).length > 40
      || typeof at !== 'number' || !Number.isFinite(at) || at <= 0 || at > now + 5_000) return []
    const checkedStopped = validateStopped(stopped, at)
    if (!checkedStopped.ok) return []
    return [{ sessionId, source, project: project.replace(/\p{Cc}/gu, '').trim(), at, ...(checkedStopped.value && { stopped: checkedStopped.value }) }]
  })
}

export class MonitorTray {
  private readonly tray: Tray
  private clickSequence = 0
  private waitingClicks: (() => unknown)[] = []
  private float: { shown(): boolean; toggle(on: boolean): void; waiting(count: number): void } | undefined
  private issues: TrayIssue[] = []
  private menu: Menu | undefined
  private cached: TrayIssue[] = []
  private readonly readySources = new Set<TraySource>()
  private readonly firstObservation = new Map<string, { size: number; identity: string }>()
  private readonly deferredSessions = new Map<string, 'all' | 'approvals'>()
  private readonly heldIssueKeys = new Map<string, { sessionId: string; at: number | null }>()
  private readonly absentSince = new Map<string, number>()
  private homesAwaitingScan: string[] = []
  private expiry: ReturnType<typeof setTimeout> | undefined
  private signature = '[]'
  private pending: readonly { id: number; title: string; createdAt?: number | null }[] = []
  private cases: { key: string; label: string; sortKey: string; at?: number; session?: string }[] = []
  /** 项目的那个会话自己已经在问他的，不为同一件事再列一条；额度用完停下的不是同一件事。 */
  private get asks() {
    const asking = new Set(this.issues.flatMap(({ kind, stopped, sessionId }) => kind === 'approval' && !stopped ? [sessionId] : []))
    return this.cases.filter(({ key, session }) => (key === dailyFocus || !this.disabled.includes('claude')) && !(session && asking.has(session)))
  }
  private readonly reportedQuotas = new Map<string, { resetsAt: number | undefined; reportedAt: number }>()
  private usageWasFresh = false
  private staleReportAt: number | undefined
  private readonly startedAt = Date.now()
  private readonly lastCompletedAt = new Map<string, number>()
  private readonly stoppedResetTimers = new Map<string, { at: number; resetsAt: number; timer: ReturnType<typeof setTimeout> }>()
  private readonly notifiedResets = new Map<string, number>()
  /** 各会话最近一次按「出错」弹过的那次失败的时间：入口判明以后，同一次失败会再按「中途停下」报一遍，不再弹。 */
  private readonly notifiedErrors = new Map<string, number>()
  /** 上一轮读不通的会话。旧卡还留着，但说不准是不是已经接着跑了。 */
  private unread: (id: string) => boolean = () => false
  private disabled: readonly MonitorSwitch[] = []
  private muted = false
  private quotaEnabled = true
  private doneEnabled = false
  constructor(iconPath: string, private readonly open: () => void, private readonly focus: (issue: SessionFocus) => void, private readonly quit: () => void,
    private readonly focusCard: (id: number) => void = () => open(), private readonly openSession?: OpenSession,
    private readonly isForeground: () => boolean = () => false, private readonly focusGroup?: (key: string) => void) {
    const image = nativeImage.createFromPath(iconPath).resize({ width: 18, height: 18 })
    image.setTemplateImage(true)
    this.tray = new Tray(image)
    this.tray.on('click', () => this.activate())
    this.tray.on('right-click', () => this.tray.popUpContextMenu(this.menu))
    this.render()
  }
  private activate() {
    const total = this.issues.length + this.pending.length + this.asks.length
    if (total > 1) this.tray.popUpContextMenu(this.menu)
    else if (this.pending.length === 1) this.openCard(this.pending[0]!.id)
    else if (this.asks.length === 1) this.openGroup(this.asks[0]!.key)
    else if (this.issues.length === 1) void this.openIssue(this.issues[0]!)
    else this.open()
  }
  /** 点浮标上的 Claude：只有一件等着就直接打开，几件就列出来；出错的不算，和红点的数对得上。 */
  openWaiting(window: Electron.BrowserWindow) {
    if (this.waitingClicks.length > 1) this.menu?.popup({ window })
    else (this.waitingClicks[0] ?? this.open)()
  }
  /** 有浮标以后，菜单栏只留图标，等着处理的数写在浮标上。 */
  attachFloat(float: MonitorTray['float']) {
    this.float = float
    this.render()
  }
  refreshFloat() { this.render() }
  private retainIssueKeys(listed: ReadonlySet<string>, canRead: (id: string) => boolean, pendingQuestions: ReadonlySet<string>) {
    const now = Date.now()
    // 会话暂时离开清单或重新核对问题时保留旧卡号，恢复后仍能区分新旧。
    for (const [key, { sessionId, at }] of this.heldIssueKeys) {
      const expired = sessionDecisionExpired(at, now)
      if (expired || (listed.has(sessionId) && canRead(sessionId) && !pendingQuestions.has(sessionId))) this.heldIssueKeys.delete(key)
    }
    for (const issue of this.cached) {
      for (const key of notificationKeys(issue)) {
        if (canRead(issue.sessionId) && (!listed.has(issue.sessionId) || (pendingQuestions.has(issue.sessionId) && issue.kind === 'approval'))) {
          this.heldIssueKeys.set(key, { sessionId: issue.sessionId, at: issue.timeRecorded === false ? null : issue.at })
        }
      }
    }
  }
  awaitingBaseline(id: string) { return this.firstObservation.has(id) || this.deferredSessions.has(id) }
  private firstScan(id: string) {
    const source = sessionSource(id)
    return !!source && (!this.readySources.has(source) || sessionInCodexHomes(id, this.homesAwaitingScan))
  }
  needsBaseline(id: string) { return this.firstScan(id) || this.awaitingBaseline(id) }
  observeLogs(files: readonly (ListedLog & { size: number; identity: string })[]) {
    for (const file of files) {
      const id = file.product + ':' + file.path
      if (this.needsBaseline(id) && !this.firstObservation.has(id)) {
        this.firstObservation.set(id, { size: file.size, identity: file.identity })
      }
    }
  }
  observeFailed(ids: ReadonlySet<string>) {
    for (const id of ids) if (this.firstScan(id)) this.deferredSessions.set(id, 'all')
  }
  private pruneAbsentSessions(listed: ReadonlySet<string>, canRead: (id: string) => boolean): void {
    const tracked = new Set([...this.firstObservation.keys(), ...this.deferredSessions.keys()])
    for (const { sessionId } of this.heldIssueKeys.values()) tracked.add(sessionId)
    for (const { sessionId } of this.cached) tracked.add(sessionId)
    const now = Date.now()
    const expired = new Set<string>()
    for (const [id, since] of this.absentSince) {
      if (!tracked.has(id) || !canRead(id)) this.absentSince.delete(id)
      else if (now - since > sessionDecisionLifetime) {
        expired.add(id)
        this.absentSince.delete(id)
        this.firstObservation.delete(id)
        this.deferredSessions.delete(id)
      } else if (listed.has(id)) this.absentSince.delete(id)
    }
    for (const id of tracked) {
      if (!listed.has(id) && canRead(id) && !expired.has(id) && !this.absentSince.has(id)) this.absentSince.set(id, now)
    }
    if (expired.size) {
      for (const [key, { sessionId }] of this.heldIssueKeys) if (expired.has(sessionId)) this.heldIssueKeys.delete(key)
    }
  }
  async update(next: readonly TrayIssue[], health: TrayHealth, sessionIds: Iterable<string>, disabled: readonly MonitorSwitch[] = [], failedSessionIds: ReadonlySet<string> = new Set(), pendingQuestions: ReadonlySet<string> = new Set(),
    changedRecord: (id: string, offset: number, card: string) => boolean | Promise<boolean | undefined> = () => false,
    verification?: { check(id: string): Promise<boolean>; current(): boolean; deferChanges(): void },
    completions: readonly SessionCompletionReport[] = [], dismissed: ReadonlySet<string> = new Set()) {
    const listed = new Set(sessionIds)
    const unresolved = new Set<string>()
    const canRead = (id: string) => health[sessionSource(id)!] === 'ok' && !failedSessionIds.has(id) && !unresolved.has(id)
    const readable = (issue: TrayIssue) => canRead(issue.sessionId)
    this.pruneAbsentSessions(listed, canRead)
    const previous = new Set(this.cached.flatMap(notificationKeys))
    for (const [key, { at }] of this.heldIssueKeys) if (!sessionDecisionExpired(at, Date.now())) previous.add(key)
    const isFresh = (issue: TrayIssue) => {
      const deferred = this.deferredSessions.get(issue.sessionId)
      if (notificationKeys(issue).some(key => previous.has(key))) return false
      const first = this.firstObservation.get(issue.sessionId)
      if (first) {
        const location = attentionRecord(issue.issueId)
        if (location) {
          const { offset, position } = location
          const card = JSON.stringify([position, issue.timeRecorded === false ? null : issue.at, issue.contentDigest])
          return physicalIdentity(location.identity) !== physicalIdentity(first.identity) || offset >= first.size || changedRecord(issue.sessionId, offset, card)
        }
      }
      return !this.firstScan(issue.sessionId) && deferred !== 'all' && !(deferred === 'approvals' && issue.kind === 'approval')
    }
    const reliable = new Map(next.filter(readable).map(issue => [issueKey(issue), issue]))
    const fresh: TrayIssue[] = []
    for (const issue of reliable.values()) {
      if (unresolved.has(issue.sessionId)) continue
      const result = isFresh(issue)
      const changed = typeof result === 'boolean' ? result : await result
      if (verification && !verification.current()) return false
      if (changed === undefined) unresolved.add(issue.sessionId)
      // 一轮停下只走完成上报通知，不经出错或等你处理通道重复弹窗。
      else if (changed && !issue.stopped && !disabled.includes(issue.source) && !disabled.includes(issue.kind)) fresh.push(issue)
    }
    // 一条通知只依赖一份日志。原生卡按上报顺序逐张发送，普通提醒按会话合并。
    const notices = fresh.filter(issue => issue.nativeKind).map(issue => [issue])
    notices.push(...Map.groupBy(fresh.filter(issue => !issue.nativeKind), issue => issue.sessionId).values())
    let completionsPending = false
    const settled = verification && notices.length ? Promise.withResolvers<void>() : undefined
    try {
      for (const batch of notices) {
        const id = batch[0]!.sessionId
        if (!canRead(id)) continue
        if (verification) {
          const ok = await verification.check(id)
          if (!verification.current()) return false
          if (!ok) continue
        }
        const live = batch.filter(issue => !sessionDecisionExpired(issue.timeRecorded === false ? null : issue.at, Date.now()))
        if (!live.length || !Notification.isSupported()) continue
        this.notifyIssues(live, settled?.promise)
        for (const issue of live) if (issue.kind === 'error') this.notifiedErrors.set(id, Math.max(issue.at, this.notifiedErrors.get(id) ?? 0))
        // 新清单可能打断余下的核对，已经发出的卡号要留到相应会话提交为止。
        for (const issue of live) for (const key of notificationKeys(issue)) {
          this.heldIssueKeys.set(key, { sessionId: id, at: issue.timeRecorded === false ? null : issue.at })
        }
      }
      if (completions.length) {
        const result = await this.notifyCompletions(completions, disabled, canRead, verification)
        if (result === 'superseded') return false
        completionsPending = result === 'pending'
      }
    } finally {
      // 通知可能在同批最后一张卡核对前被点击，等本次同步提交完托盘再定位。
      settled?.resolve()
    }
    verification?.deferChanges()
    this.retainIssueKeys(listed, canRead, pendingQuestions)
    // 读不到日志的会话保留旧卡，用户已经说不用处理的除外。
    const keep = this.cached.filter(item => !readable(item) && !dismissed.has(dismissedKey(item.sessionId, item.issueId)))
    this.cached = [...new Map([...keep, ...next.filter(readable)].map(issue => [issueKey(issue), issue])).values()]
    this.unread = id => !canRead(id)
    this.applySettings(disabled)
    // 只延后首次扫描时的基线。等待入口的会话仍照常显示和通知错误。
    for (const id of pendingQuestions) {
      const source = sessionSource(id)
      if (source && health[source] === 'ok' && this.firstScan(id)) this.deferredSessions.set(id, 'approvals')
    }
    for (const id of failedSessionIds) {
      const source = sessionSource(id)
      if (source && health[source] === 'ok' && this.firstScan(id)) this.deferredSessions.set(id, 'all')
    }
    // 只有首扫当轮才借暂缓标记压住旧卡；之后补算未完的会话不能吞掉没有位置的新提醒。
    for (const id of unresolved) if (this.firstScan(id)) this.deferredSessions.set(id, 'all')
    for (const id of this.deferredSessions.keys()) {
      if (!listed.has(id) || !canRead(id)) continue
      if (pendingQuestions.has(id)) this.deferredSessions.set(id, 'approvals')
      else this.deferredSessions.delete(id)
    }
    for (const id of this.firstObservation.keys()) {
      // 旧卡还在补算或本轮读不通的会话保留开机观测，等下一轮判定。
      if (!this.deferredSessions.has(id) && canRead(id)) this.firstObservation.delete(id)
    }
    for (const source of attentionSources) if (health[source] === 'ok') this.readySources.add(source)
    if (health.codex === 'ok') this.homesAwaitingScan = []
    return unresolved.size === 0 && !completionsPending
  }
  private async notifyCompletions(completions: readonly SessionCompletionReport[], disabled: readonly MonitorSwitch[], canRead: (id: string) => boolean,
    verification?: { check(id: string): Promise<boolean>; current(): boolean }): Promise<'sent' | 'pending' | 'superseded'> {
    let pending = false
    for (const seen of [this.lastCompletedAt, this.notifiedErrors]) for (const [id, at] of seen) if (at < Date.now() - COMPLETION_MEMORY_MS) seen.delete(id)
    const latest = new Map<string, SessionCompletionReport>()
    for (const item of completions) {
      if (!canRead(item.sessionId)) continue
      const existing = latest.get(item.sessionId)
      if (!existing || item.at > existing.at) latest.set(item.sessionId, item)
    }
    for (const item of latest.values()) {
      const previous = this.lastCompletedAt.get(item.sessionId)
      if (previous !== undefined && item.at <= previous) continue
      const wanted = item.at > this.startedAt && (item.stopped ? !disabled.includes('error') : this.doneEnabled) && !disabled.includes(item.source) && !this.isForeground() && Notification.isSupported()
      // Antigravity 一次性运行的标记写在另一份日志里，可能比转录晚出现。等过补写时间再判断。
      if (wanted && item.source === 'antigravity' && Date.now() < item.at + PRINT_FLUSH_MS) { pending = true; continue }
      // 日志还在变或入口还没判明时先不记，下一轮重新判断。
      if (wanted && verification) {
        const ok = await verification.check(item.sessionId)
        if (!verification.current()) return 'superseded'
        if (!ok) { pending = true; continue }
      }
      this.lastCompletedAt.set(item.sessionId, item.at)
      if (!wanted || item.stopped && (this.notifiedErrors.get(item.sessionId) ?? 0) >= item.at) continue
      const title = item.project ? `${names[item.source]} · ${item.project}` : names[item.source]
      const body = item.stopped ? stoppedNoticeBody(item.stopped) : '做完了'
      showNotice({ title, body }, () => this.focus({ sessionId: item.sessionId, whole: true }))
    }
    return pending ? 'pending' : 'sent'
  }
  /** 维护额度用完停下会话的到点再提醒定时器：仍在停下且到点时通知一次，过期或不在线不补弹。 */
  private syncStoppedResetTimers(): void {
    const now = Date.now()
    const wanted = new Map<string, { issue: TrayIssue; resetsAt: number }>()
    for (const issue of this.cached) {
      const resetsAt = issue.stopped?.reason === 'quota' ? issue.stopped.resetsAt : undefined
      if (resetsAt === undefined || issue.timeRecorded === false || !(issue.at > 0)) continue
      if (resetsAt <= this.startedAt) continue
      if ((this.notifiedResets.get(issue.sessionId) ?? 0) >= issue.at) continue
      const prior = wanted.get(issue.sessionId)
      if (!prior || issue.at > prior.issue.at) wanted.set(issue.sessionId, { issue, resetsAt })
    }
    for (const [id, entry] of this.stoppedResetTimers) {
      const next = wanted.get(id)
      if (!next || next.issue.at !== entry.at || next.resetsAt !== entry.resetsAt) {
        clearTimeout(entry.timer)
        this.stoppedResetTimers.delete(id)
      }
    }
    const fire = (sessionId: string, at: number, resetsAt: number) => {
      const entry = this.stoppedResetTimers.get(sessionId)
      if (entry && entry.at === at && entry.resetsAt === resetsAt) this.stoppedResetTimers.delete(sessionId)
      const current = this.cached.find(item =>
        item.sessionId === sessionId && item.at === at && item.stopped?.reason === 'quota' && item.stopped.resetsAt === resetsAt)
      if (!current) return
      const currentNow = Date.now()
      if (currentNow < resetsAt) {
        const timer = setTimeout(() => fire(sessionId, at, resetsAt), Math.min(resetsAt - currentNow, 2_147_483_647))
        this.stoppedResetTimers.set(sessionId, { at, resetsAt, timer })
        return
      }
      // 日志读不通时先不说，等读通的那一轮再看是不是还停着。
      if (this.unread(sessionId) || (this.notifiedResets.get(sessionId) ?? 0) >= at) return
      this.notifiedResets.set(sessionId, at)
      if (this.disabled.includes('error') || this.disabled.includes(current.source) || this.isForeground() || !Notification.isSupported()) return
      const title = current.project ? `${names[current.source]} · ${current.project}` : names[current.source]
      showNotice({ title, body: STOPPED_RESET_NOTICE_BODY }, () => this.focus({ sessionId: current.sessionId, whole: true }))
    }
    for (const [sessionId, { issue, resetsAt }] of wanted) {
      if (resetsAt <= now) {
        fire(sessionId, issue.at, resetsAt)
        continue
      }
      const existing = this.stoppedResetTimers.get(sessionId)
      if (existing && existing.at === issue.at && existing.resetsAt === resetsAt) continue
      const timer = setTimeout(() => fire(sessionId, issue.at, resetsAt), Math.min(resetsAt - now, 2_147_483_647))
      this.stoppedResetTimers.set(sessionId, { at: issue.at, resetsAt, timer })
    }
  }
  private notifyIssues(issues: TrayIssue[], settled?: Promise<void>) {
    const first = issues[0]!
    const source = names[first.source] + (first.project ? ' · ' + first.project + ' ' : '')
    const title = first.project ? `${names[first.source]} · ${first.project}` : names[first.source]
    const waitCount = issues.filter(issue => issue.kind === 'approval').length
    const errorCount = issues.length - waitCount
    const body = issues.length === 1
      ? first.kind === 'approval'
        ? (first.summary ? `等你处理：${first.summary}` : '等你处理')
        : (first.summary ? `出错了：${first.summary}` : '出错了')
      : waitCount && errorCount ? `${waitCount} 件等你处理 · ${errorCount} 项出错`
      : waitCount ? `${waitCount} 件等你处理`
      : `${errorCount} 项出错`
    const options = first.nativeKind
      ? { title: source + '在' + nativeLabels[first.nativeKind], body: first.question || '打开原会话处理' }
      : { title, body }
    showNotice(options, () => issues.length === 1 ? this.openIssue(first, settled) : this.open())
  }
  reportUsageAlerts(items: UsageReport): true | number {
    if (items === 'withdraw-stale') {
      this.staleReportAt = undefined
      return true
    }
    let recheckAt = Infinity
    const now = Date.now()
    this.staleReportAt = items[0]?.kind === 'stale' ? items[0].staleSince : undefined
    if (!items.length || items.some(item => item.kind !== 'stale' && !usageStale(item.observedAt, now))) this.usageWasFresh = true
    if (!this.quotaEnabled || !Notification.isSupported()) return true
    for (const item of items) {
      if (item.kind === 'stale') continue
      if (usageStale(item.observedAt, now) || this.disabled.includes(item.agent) || (item.resetsAt !== undefined && item.resetsAt <= now)
        || (item.kind === 'short' && item.runsOutAt <= now)) continue
      const keys = quotaAlertKeys(item)
      const previous = this.reportedQuotas.get(keys[0])
      const duration = (item.window === '5h' ? 5 : 7 * 24) * 3_600_000
      if (item.resetsAt === undefined) {
        if (previous?.resetsAt !== undefined && item.observedAt <= previous.resetsAt) continue
        const due = previous?.resetsAt ?? (previous ? previous.reportedAt + duration + 1 : now)
        // 同批内容也会随时间到期，通知预加载脚本届时重新投递。
        recheckAt = Math.min(recheckAt, now < due ? due : now + duration + 1)
        if (now < due) continue
      } else if (previous) {
        if (previous.resetsAt !== undefined) {
          if (item.resetsAt - previous.resetsAt <= QUOTA_RESET_TOLERANCE_MS) continue
        } else if (previous.reportedAt >= item.resetsAt - duration - QUOTA_RESET_TOLERANCE_MS) {
          previous.resetsAt = item.resetsAt
          continue
        }
      }
      for (const key of keys) this.reportedQuotas.set(key, { resetsAt: item.resetsAt, reportedAt: now })
      showNotice(usageNotification(item, now, names), this.open)
    }
    return Number.isFinite(recheckAt) ? recheckAt : true
  }
  notifyCodexBar(problem: CodexBarProblem, observedAt: number): boolean {
    if (!this.quotaEnabled || !Notification.isSupported() || attentionSources.every(agent => this.disabled.includes(agent))) return false
    if (problem === 'running' && (!this.usageWasFresh || observedAt !== this.staleReportAt)) return false
    const message = problem === 'running' ? usageNotification({ kind: 'stale', staleSince: observedAt }, Date.now(), names)
      : { title: problem === 'missing' ? '没装 CodexBar' : '额度数据停了', body: {
        missing: '剩余额度由 CodexBar 提供。装上并打开它后，这里会显示各家还剩多少。',
        'open-failed': 'CodexBar 无法自动打开，额度数据停了。请手动打开 CodexBar。',
        unrecovered: 'CodexBar 没在更新额度，自动重新打开也没恢复。请看一下 CodexBar。',
      }[problem] }
    showNotice(message, this.open)
    return true
  }
  private openCard(id: number): void {
    this.clickSequence++
    this.focusCard(id)
  }
  private openGroup(key: string): void {
    this.clickSequence++
    this.focusGroup?.(key)
    this.open()
  }
  private async openIssue(issue: TrayIssue, settled?: Promise<void>): Promise<void> {
    const sequence = ++this.clickSequence
    if (settled) {
      await settled
      if (sequence !== this.clickSequence) return
    }
    if (!issue.nativeKind) { this.focus(issue); return }
    const keys = notificationKeys(issue)
    const current = this.issues.find(item => notificationKeys(item).some(key => keys.includes(key)))
    if (!current) { this.open(); return }
    const result = await this.openSession?.(current.sessionId, current.issueId).catch(() => undefined)
    if (sequence !== this.clickSequence) return
    if (result?.ok === false && result.reason === 'decision-resolved') this.open()
    else if (!result?.ok) this.focus({ ...current, openFailed: true })
  }
  /** Unanswered agent-autoloop cards: counted in the menu bar and listed first in the menu. */
  setPending(cards: readonly (Pick<AutoloopCard, 'id' | 'title'> & { createdAt?: number | null })[]): void {
    const next = cards.map(({ id, title, createdAt }) => ({ id, title, ...(createdAt !== undefined && { createdAt }) }))
    if (JSON.stringify(next) === JSON.stringify(this.pending)) return
    this.pending = next
    this.render()
  }
  /** 立项里等他动手的，和提醒是同几条，字用提醒的标题；key 点了去那份立项书。 */
  setCases(cases: readonly (Pick<Waiting, 'key' | 'title' | 'session'> & { id?: string; at?: number })[]): void {
    const next = cases.map(({ id, key, title, at, session }) => ({
      key,
      label: truncate(title, 40),
      sortKey: 'case:' + (id ?? key),
      ...(at !== undefined && { at }),
      ...(session && { session }),
    }))
    if (JSON.stringify(next) === JSON.stringify(this.cases)) return
    this.cases = next
    this.render()
  }
  /**
   * Announce cards that appeared after startup, once each. Follows the "等你确认时提醒" switch.
   * @param cards - cards not seen before.
   */
  announce(cards: readonly Pick<AutoloopCard, 'id' | 'title'>[]): void {
    if (!cards.length || this.muted || !Notification.isSupported()) return
    for (const card of cards) showNotice({ title: '等你处理', body: card.title }, () => this.openCard(card.id))
  }
  changeHomes(roots: readonly string[], disabled: readonly MonitorSwitch[], added: readonly string[] = []) {
    this.homesAwaitingScan = this.homesAwaitingScan.filter(path => !roots.includes(path))
    this.homesAwaitingScan.push(...added)
    for (const id of this.absentSince.keys()) if (sessionInCodexHomes(id, roots)) this.absentSince.delete(id)
    for (const id of this.firstObservation.keys()) if (sessionInCodexHomes(id, roots)) this.firstObservation.delete(id)
    for (const id of this.deferredSessions.keys()) if (sessionInCodexHomes(id, roots)) this.deferredSessions.delete(id)
    for (const id of this.lastCompletedAt.keys()) if (sessionInCodexHomes(id, roots)) this.lastCompletedAt.delete(id)
    for (const id of this.notifiedResets.keys()) if (sessionInCodexHomes(id, roots)) this.notifiedResets.delete(id)
    for (const [id, entry] of this.stoppedResetTimers) if (sessionInCodexHomes(id, roots)) {
      clearTimeout(entry.timer)
      this.stoppedResetTimers.delete(id)
    }
    for (const [key, issue] of this.heldIssueKeys) if (sessionInCodexHomes(issue.sessionId, roots)) this.heldIssueKeys.delete(key)
    this.cached = this.cached.filter(issue => !sessionInCodexHomes(issue.sessionId, roots))
    this.applySettings(disabled)
  }
  /** Refilter cached items immediately, including the last successful scan of an unavailable source. */
  applySettings(disabled: readonly MonitorSwitch[], options?: { quota?: boolean; done?: boolean }): void {
    clearTimeout(this.expiry)
    const now = Date.now()
    let expires = Infinity
    this.cached = this.cached.filter(issue => {
      if (issue.timeRecorded === false || issue.at <= 0) return true
      if (sessionDecisionExpired(issue.at, now)) return false
      expires = Math.min(expires, issue.at + sessionDecisionLifetime + 1)
      return true
    })
    if (Number.isFinite(expires)) {
      this.expiry = setTimeout(() => this.applySettings(this.disabled), Math.min(expires - now, 2_147_483_647))
    }
    const previousAsks = this.asks.length
    this.disabled = disabled
    this.muted = disabled.includes('approval')
    if (options?.quota !== undefined) this.quotaEnabled = options.quota
    if (options?.done !== undefined) this.doneEnabled = options.done
    this.syncStoppedResetTimers()
    this.issues = this.cached.filter(item => !disabled.includes(item.source) && (item.nativeKind || item.stopped || !disabled.includes(item.kind)))
    const signature = JSON.stringify(this.issues.map(issue => JSON.stringify([issueKey(issue), issue.stepId, issue.at, issue.source, issue.kind, issue.project, issue.nativeKind, issue.stopped, issue.question, issue.summary, issue.timeRecorded])).sort())
    if (signature === this.signature && previousAsks === this.asks.length) return
    this.signature = signature
    this.render()
  }
  private render(): void {
    const approvals = this.issues.filter(issue => issue.kind === 'approval')
    const errors = this.issues.filter(issue => issue.kind === 'error')
    const attention = errors.length
    const sortedErrors = [...errors].sort((a, b) => compareLatestOrder(
      { at: a.timeRecorded === false ? null : a.at, key: 'error:' + a.sessionId + ':' + (a.issueId ?? a.stepId ?? '') },
      { at: b.timeRecorded === false ? null : b.at, key: 'error:' + b.sessionId + ':' + (b.issueId ?? b.stepId ?? '') },
    ))
    const visibleErrors = sortedErrors.slice(0, 30)
    const more = attention > visibleErrors.length ? `还有 ${attention - visibleErrors.length} 项，打开监控台查看` : ''
    const decisions = this.pending.length + this.asks.length + approvals.length
    const waiting = decisions ? `等你处理 · ${decisions}` : ''
    this.float?.waiting(decisions)
    this.tray.setTitle(this.float ? '' : waiting ? waiting + (attention ? ` · 关注 ${attention}` : '') : attention ? String(attention) : '')
    this.tray.setToolTip(['Agent 监控台', waiting, attention ? `${attention} 项出错` : ''].filter(Boolean).join(' · '))
    if (process.env.DSH_MONITOR_TEST_MARKERS === '1') console.log('DSH_TRAY_STATE ' + JSON.stringify({ count: this.issues.length, bounds: this.tray.getBounds(), displays: screen.getAllDisplays().map(display => display.bounds) }))
    type WaitingRow =
      | { at?: number | null; sortKey: string; kind: 'card'; card: { id: number; title: string } }
      | { at?: number | null; sortKey: string; kind: 'ask'; ask: { key: string; label: string } }
      | { at?: number | null; sortKey: string; kind: 'issue'; issue: TrayIssue }
    const orderedWaiting: WaitingRow[] = [
      ...this.pending.map(card => ({
        at: card.createdAt ?? null,
        sortKey: 'autoloop:' + String(card.id).padStart(12, '0'),
        kind: 'card' as const,
        card,
      })),
      ...this.asks.map(ask => ({
        at: ask.at ?? null,
        sortKey: ask.sortKey,
        kind: 'ask' as const,
        ask,
      })),
      ...approvals.map(issue => ({
        at: issue.timeRecorded === false ? null : issue.at,
        sortKey: (issue.nativeKind ? 'native:' : issue.stopped ? 'stopped:' : 'question:') + issue.sessionId + ':' + (issue.issueId ?? ''),
        kind: 'issue' as const,
        issue,
      })),
    ].sort((a, b) => compareWaitingOrder({ at: a.at, key: a.sortKey }, { at: b.at, key: b.sortKey }))
    const occurrences = new Map<TraySource, number>()
    const labels = new Map<string, number>()
    const shortIds = new Map<string, number>()
    const shownIssues = [
      ...orderedWaiting.flatMap(row => row.kind === 'issue' ? [row.issue] : []),
      ...visibleErrors,
    ]
    const meta = new Map<TrayIssue, { ordinal: number; label: string; short: string | undefined }>()
    for (const issue of shownIssues) {
      const ordinal = (occurrences.get(issue.source) ?? 0) + 1
      occurrences.set(issue.source, ordinal)
      const label = menuLabel(issue, ordinal)
      labels.set(label, (labels.get(label) ?? 0) + 1)
      const short = shortSessionId(issue.sessionId)
      if (short) shortIds.set(short, (shortIds.get(short) ?? 0) + 1)
      meta.set(issue, { ordinal, label, short })
    }
    const formatIssue = (issue: TrayIssue) => {
      const info = meta.get(issue)!
      let { label } = info
      let suffix = ''
      if (labels.get(label)! > 1) {
        const id = info.short && shortIds.get(info.short) === 1 ? info.short : [info.short, info.ordinal].filter(Boolean).join(' · ')
        suffix = ' · ' + id
        label = menuLabel(issue, info.ordinal, suffix)
      }
      return { label, suffix, click: () => this.openIssue(issue) }
    }
    const waitingItems = orderedWaiting.map(row =>
      row.kind === 'card' ? { label: truncate(row.card.title, 40), suffix: '', click: () => this.openCard(row.card.id) }
      : row.kind === 'ask' ? { label: row.ask.label, suffix: '', click: () => this.openGroup(row.ask.key) }
      : formatIssue(row.issue),
    )
    this.waitingClicks = waitingItems.map(item => item.click)
    const errorItems = visibleErrors.map(formatIssue)
    const entries = uniqueMenuItems([...waitingItems, ...errorItems], [waiting, more, '打开监控台', '显示桌面浮标', '退出'].filter(Boolean))
    const waitEntries = entries.slice(0, waitingItems.length)
    const errEntries = entries.slice(waitingItems.length)
    this.menu = Menu.buildFromTemplate([
      ...(waiting ? [{ label: waiting, enabled: false }] : []), ...waitEntries, ...(waitEntries.length ? [{ type: 'separator' as const }] : []),
      ...errEntries, ...(more ? [{ label: more, click: this.open }] : []), ...(errEntries.length || more ? [{ type: 'separator' as const }] : []),
      { label: '打开监控台', click: this.open },
      ...(this.float ? [{ label: '显示桌面浮标', type: 'checkbox' as const, checked: this.float.shown(), click: () => this.float?.toggle(!this.float.shown()) }] : []),
      { type: 'separator' }, { label: '退出', click: this.quit },
    ])
  }
  dispose(): void {
    clearTimeout(this.expiry)
    for (const entry of this.stoppedResetTimers.values()) clearTimeout(entry.timer)
    this.stoppedResetTimers.clear()
    this.tray.destroy()
  }
}
