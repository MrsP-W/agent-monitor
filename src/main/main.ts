import { app, BrowserWindow, dialog, ipcMain, nativeImage, Notification, powerMonitor, session, shell, webFrameMain } from 'electron'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { types } from 'node:util'
import { GenerationMonitor, generationProcesses } from './generation-monitor.ts'
import { validUsageAlerts } from './usage-alerts.ts'
import { MonitorUsageReader } from './monitor-usage.ts'
import { agentQuotas } from './agent-quota.ts'
import { AgyUsageReader, runAgy } from './agy-usage.ts'
import { CodexBarRecovery } from './codexbar-recovery.ts'
import { attentionSources, type SessionFocus } from '../shared/native-decision.ts'
import { MonitorTray, registerMonitorSettings, validateCompletions, validateDismissed, validateFailedSessionIds, validateTrayIssues, type TrayHealth } from './monitor-tray.ts'
import { createModelSettings } from './model-settings.ts'
import { createExplainKeys } from './explain-key.ts'
import { createExplainer } from './explain.ts'
import { ChatMonitor, chatQuit } from './chat.ts'
import { ChatCli } from './chat-cli.ts'
import { sessionOpener } from './open-session.ts'
import { sampleProcesses } from './generation-processes.ts'
import { ChatSessions } from './chat-sessions.ts'
import { AutoloopMonitor } from './autoloop.ts'
import { createListingEncoder } from './listing-delta.ts'
import { maxChangeFiles } from '../shared/changes.ts'
import { maxGroupFiles } from '../shared/dispatch.ts'
import { firstSentence } from '../renderer/workbench/monitor/dispatch-view.ts'
import { Dispatch } from './dispatch.ts'
import { validDraft } from './automations.ts'
import { Previews } from './preview.ts'
import { previewFrames, previewRequest, secureSession } from './preview-frame.ts'
import { Groups, renderPreviewImage, type GroupAttachInput } from './groups.ts'
import { GroupSpeech } from './group-speech.ts'
import { Committee } from './committee.ts'
import { committeeFocus } from '../shared/committee.ts'
import { Roles } from './roles.ts'
import { ClaudeProjects } from './claude-projects.ts'

app.setName('Agent 监控台')
if (!process.argv.some(arg => arg.startsWith('--user-data-dir='))) app.setPath('userData', join(app.getPath('appData'), 'Agent 监控台 v5'))
const renderer = join(__dirname, 'renderer.html')
const rendererUrl = pathToFileURL(renderer).href
let mainWindow: BrowserWindow | undefined
let screenLocked = false
let suspended = false
let monitor: GenerationMonitor | undefined
let scanGeneration = 0
let attentionReport = 0
let navigating = false
let recovery: ReturnType<typeof watchRenderer> | undefined
let tray: MonitorTray | undefined
let quitting = false
const allowed = (event: Electron.IpcMainInvokeEvent): boolean =>
  !navigating && mainWindow !== undefined && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame && event.senderFrame.url === rendererUrl

const settings = registerMonitorSettings(allowed, () => tray, (revoked, added) => {
  scanGeneration++
  monitor?.invalidateWindow()
  monitor?.setExtraHomes(settings.extraCodexHomes)
  usage.resetProjects()
  tray?.changeHomes(revoked, settings.disabled, added)
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:changed', revoked)
}, () => { void agy.cancel(); void roles.cancel() })
const modelSettings = createModelSettings(join(__dirname, 'model-schemas.json'))
const explainKeys = createExplainKeys(app.getPath('userData'), modelSettings.installed, settings)
ipcMain.handle('monitor:explain-key', (event, ...args: unknown[]) =>
  allowed(event) ? explainKeys.manage(args) : { ok: false, reason: 'keySettings' })
const explainer = createExplainer(settings, explainKeys)
ipcMain.handle('monitor:explain', (event, request: unknown) =>
  allowed(event) ? explainer.explain(request).catch(() => ({ ok: false, reason: 'invalid' })) : { ok: false, reason: 'invalid' })
const codexBar = new CodexBarRecovery((problem, observedAt) => tray?.notifyCodexBar(problem, observedAt) ?? false,
  () => attentionSources.some(agent => !settings.disabled.includes(agent)))
const chatCli = new ChatCli()
const agy = new AgyUsageReader(chatCli, () => !settings.disabled.includes('antigravity'))
const usage = new MonitorUsageReader(join(__dirname, 'monitor-usage-worker.cjs'), homedir(), undefined, codexBar.observe.bind(codexBar), agy)
// Tests point the app at a throwaway hub. The override only works beside an explicit test profile, never in a normal launch.
const autoloopOverride = process.argv.some(arg => arg.startsWith('--user-data-dir=')) ? process.env.AGENT_MONITOR_AUTOLOOP_CONFIG : undefined
const autoloop = new AutoloopMonitor({
  configPath: autoloopOverride || join(process.env.AGENT_AUTOLOOP_HOME || join(homedir(), '.agent-autoloop'), 'config.json'),
  onChange(snapshot) {
    tray?.setPending(snapshot.cards)
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:autoloop-changed', snapshot)
  },
  onNew(cards) { tray?.announce(cards) },
})
ipcMain.handle('monitor:autoloop', (event, refresh: unknown, subscribed: unknown) => {
  if (!allowed(event)) return null
  if (refresh === 'focus-subscription' && typeof subscribed === 'boolean') return recovery?.subscription('monitor:autoloop-focus', subscribed)
  return refresh === true ? autoloop.refresh() : autoloop.current()
})
ipcMain.handle('monitor:autoloop-answer', (event, id: unknown, choice: unknown, text: unknown, serviceId: unknown, version: unknown, digest: unknown) =>
  allowed(event) ? autoloop.answer(id, choice, text, serviceId, version, digest) : { ok: false, reason: 'unavailable' } as const)

const dispatch = new Dispatch({ disabled: () => settings.disabled })
const roles = new Roles(homedir(), () => settings.disabled, controller => runAgy(chatCli, ['models'], controller))
const notices = new Set<Notification>()
const groups: Groups = new Groups({
  forGroup: key => committee.forGroup(key),
  stopPreview: key => previews.stop(key),
  store: join(app.getPath('userData'), 'groups'), home: homedir(), dispatch, projects: new ClaudeProjects(homedir()), cli: chatCli, disabled: () => settings.disabled, roles: () => roles.claude(), configurable: () => roles.supported(),
  usage: request => usage.group(request),
  effectUsage: request => usage.effect(request),
  quotas: async group => agentQuotas(await usage.read(undefined, false), Date.now(), group),
  sensitiveWords: () => settings.currentExplain().sensitiveWords,
  previewImage: filePath => renderPreviewImage(nativeImage, filePath),
  openExternal: target => shell.openExternal(target),
  showItemInFolder: target => shell.showItemInFolder(target),
  openPath: filePath => shell.openPath(filePath),
  onAsks: asks => tray?.setGroupAsks(asks.map(ask => ({ ...ask, text: firstSentence(ask.text) }))),
  notify(key, name, message) {
    // 跟总览的提醒用同一组开关：等拍板、出错、用量、做完了。
    const off = message.over ? !settings.options.quota : message.kind === 'ask' ? settings.disabled.includes('approval') : message.kind === 'failed' ? settings.disabled.includes('error') : !settings.options.done
    if (off || monitorForeground() || !Notification.isSupported()) return
    const notice = new Notification({ title: message.over ? `${name}：用量超线` : message.kind === 'ask' ? `${name}：等你拍板` : message.kind === 'failed' ? `${name}：出错停下了` : message.kind === 'status' ? `${name}：自动开工` : `${name}：做完了`, body: message.text.slice(0, 160) })
    // 没人拿着的通知会被回收，点了就没反应。
    notices.add(notice)
    notice.on('click', () => { notices.delete(notice); groups.focus(key); showWindow() })
    notice.on('close', () => notices.delete(notice))
    notice.show()
  },
})
const committee = new Committee({
  home: homedir(), store: join(app.getPath('userData'), 'committee'), cli: chatCli, roles, groups, disabled: () => settings.disabled,
  quotas: async () => agentQuotas(await usage.read(undefined, false), Date.now(), 'Gemini'),
  folders: async () => groups.folders(),
  changed() {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:committee-changed')
  },
  notify(id, kind, title, body) {
    if ((kind === 'done' ? !settings.options.done : settings.disabled.includes(kind)) || monitorForeground() || !Notification.isSupported()) return
    const notice = new Notification({ title, body })
    notices.add(notice)
    notice.on('click', () => { notices.delete(notice); groups.focus(kind === 'done' ? id : committeeFocus + id); showWindow() })
    notice.on('close', () => notices.delete(notice))
    notice.show()
  },
})
const previews = new Previews({
  store: join(app.getPath('userData'), 'preview-processes'), home: homedir(),
  directory: key => groups.previewDirectory(key),
  environment: async () => {
    await chatCli.refreshShellEnvironment()
    return chatCli.environment('claude', await chatCli.root('claude'))
  },
  imageFromPng: bytes => nativeImage.createFromBuffer(bytes),
  window: () => mainWindow, openPath: path => shell.openPath(path),
})
previews.onChange(key => {
  if (mainWindow && !mainWindow.isDestroyed() && !navigating) mainWindow.webContents.send('monitor:changed', undefined, key)
})
const running = (origin: string, localPort?: number) => previews.running(origin, localPort)
const allowsPreview = (details: Parameters<typeof previewRequest>[0]) =>
  !navigating && previewRequest(details, mainWindow?.webContents.mainFrame, rendererUrl, running)

async function parseAttachInput(input: unknown): Promise<GroupAttachInput | null> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 1 && keys[0] === 'path') {
    if (typeof record.path !== 'string' || !record.path || record.path.includes('\0') || !isAbsolute(record.path)) return null
    const info = await stat(record.path).catch(() => null)
    if (!info?.isFile()) return null
    return { path: record.path }
  }
  if (keys.length === 2 && 'name' in record && 'bytes' in record) {
    if (typeof record.name !== 'string' || record.name.includes('\0') || !types.isUint8Array(record.bytes)) return null
    return { name: record.name, bytes: record.bytes }
  }
  return null
}

ipcMain.handle('monitor:dispatch', async (event, ...args: unknown[]) => {
  const [action, id, text, ask, files, look, named] = args
  if (typeof action === 'string' && action.startsWith('committee-')) {
    const denied = action === 'committee-attach' ? 'failed' : action === 'committee-read' || action === 'committee-begin' ? null
      : action === 'committee-check-name' ? 'taken' : false
    if (!allowed(event) || quitting || settings.disabled.includes('claude')) return denied
    switch (action) {
      case 'committee-read': return args.length === 1 ? committee.read() : null
      case 'committee-attach': {
        const source = args.length === 2 ? await parseAttachInput(id) : null
        return source ? committee.attach(source) : 'failed'
      }
      case 'committee-discard': return args.length === 2 && committee.discard(id)
      case 'committee-begin': return args.length === 3 ? committee.begin(id, text) : null
      case 'committee-meet': return args.length === 3 && committee.meet(id, text)
      case 'committee-settle': return args.length === 3 && committee.settle(id, text)
      case 'committee-carry-on': return args.length === 2 && committee.carryOn(id)
      case 'committee-drop': return args.length === 2 && committee.drop(id)
      case 'committee-pick': return args.length === 4 && committee.pick(id, text, ask)
      case 'committee-set-project-bot': return args.length === 4 && committee.setProjectBot(id, text, ask)
      case 'committee-set-bot': return args.length === 4 && committee.setBot(id, text, ask)
      case 'committee-revise': return args.length === 3 && committee.revise(id, text)
      case 'committee-shelve': return args.length === 2 && committee.shelve(id)
      case 'committee-check-name': return args.length === 3 ? committee.checkName(id, text) : 'taken'
      case 'committee-approve': return args.length === 4 && committee.approve(id, text, ask)
      case 'committee-resume': return args.length === 2 ? committee.resume(id) : args.length === 3 && text === 'back' && committee.back(id)
      default: return null
    }
  }
  const refused = action === 'commit-changes' || action === 'open-thing' || action === 'merge-thing' ? { state: 'failed' } : action === 'stop' || action === 'compact' || action === 'say' || action === 'attach' ? 'failed' : action === 'judge' || action === 'halt' || action === 'drop-thing' || action === 'open-file' || action === 'open-result' ? false : null
  if (!allowed(event)) return refused
  if (args.length === 1) return action === 'groups' ? groups.groups() : action === 'board' ? groups.board() : action === 'decisions' ? groups.decisions() : action === 'recap' ? groups.recap() : action === 'roles' ? roles.read() : refused
  if (action === 'set-role') return args.length === 5 ? roles.set(id, text, ask, args[4]) : refused
  if (action === 'effect') return args.length === 2 && (id === 7 || id === 30) ? groups.effect(id) : refused
  if (typeof id !== 'string') return refused
  if (!quitting && args.length === 2) {
    if (action === 'preview-read') return previews.read(id)
    if (action === 'preview-start') return previews.start(id)
    if (action === 'preview-stop') return previews.stop(id)
  }
  if (!quitting && args.length === 3) {
    if (action === 'preview-file' && typeof text === 'number') return previews.openFile(id, text)
    if (action === 'preview-capture' && text && typeof text === 'object' && !Array.isArray(text)) return previews.capture(id, text as Electron.Rectangle)
  }
  if (action === 'judge') return !quitting && args.length === 5 && typeof text === 'string' && typeof ask === 'string' &&
    (files === 'met' || files === 'unmet') && groups.judge(id, text, ask, files)
  if (action === 'rules') return args.length === 2 ? groups.rules(id) : null
  if (action === 'save-rule') return !quitting && (args.length === 3 || args.length === 4) && validDraft(text) && (ask === undefined || typeof ask === 'string') ? groups.saveRule(id, text, ask) : null
  if (action === 'pause-rule') return !quitting && args.length === 4 && typeof text === 'string' && typeof ask === 'boolean' ? groups.pauseRule(id, text, ask) : null
  if (action === 'remove-rule') return !quitting && args.length === 3 && typeof text === 'string' ? groups.removeRule(id, text) : null
  if (action === 'run-rule') return !quitting && args.length === 3 && typeof text === 'string' ? groups.runRule(id, text) : null
  if (action === 'change-text') {
    const [, , place, path, commit] = args
    return (args.length === 4 || args.length === 5) && typeof place === 'string' && typeof path === 'string' &&
      (commit === undefined || typeof commit === 'string') ? groups.changeText(id, place, path, commit) : refused
  }
  if (action === 'commit-changes') {
    const [, , place, paths, stamp, message] = args
    return !quitting && args.length === 6 && typeof place === 'string' && Array.isArray(paths) && paths.length > 0 &&
      paths.length <= maxChangeFiles && [...paths].every(path => typeof path === 'string') && typeof stamp === 'string' &&
      typeof message === 'string' ? groups.commitChanges(id, place, paths, stamp, message) : refused
  }
  if (action === 'open-thing') {
    const [, , words, files, look] = args
    const validFiles = files === undefined || (Array.isArray(files) && files.length <= maxGroupFiles && files.every(item => typeof item === 'string'))
    return !quitting && args.length <= 5 && typeof words === 'string' && validFiles && (look === undefined || typeof look === 'boolean') ? groups.openThing(id, words, files, look) : refused
  }
  if (action === 'merge-thing') {
    const [, , stamp, message, secrets] = args
    return !quitting && args.length <= 5 && typeof stamp === 'string' && typeof message === 'string' && (secrets === undefined || typeof secrets === 'boolean') ? groups.mergeThing(id, stamp, message, secrets) : refused
  }
  if (action === 'say') {
    const validFiles = files === undefined || (Array.isArray(files) && files.length <= maxGroupFiles && files.every(item => typeof item === 'string'))
    return args.length <= 7 && typeof text === 'string' && (named === undefined || typeof named === 'string') && (ask === undefined || typeof ask === 'string') && validFiles && (look === undefined || typeof look === 'boolean') && !quitting ? groups.say(id, text, ask, files, look, named) : refused
  }
  if (action === 'attach') {
    if (args.length !== 3 || quitting) return refused
    const source = await parseAttachInput(text)
    return source ? groups.attach(id, source) : refused
  }
  if (action === 'open-result') return args.length === 4 && typeof text === 'string' && typeof ask === 'number' && Number.isInteger(ask) && ask >= 0 && ask < 5 ? groups.openResult(id, text, ask) : false
  if (action === 'discard') return args.length === 3 && typeof text === 'string' ? groups.discard(id, text) : false
  if (action === 'chat') {
    if (args.length === 2) return groups.chat(id)
    return args.length === 3 && typeof text === 'string' ? groups.chat(id, text) : refused
  }
  if (args.length !== 2) return refused
  if (action === 'recap') return groups.recap(id)
  if (action === 'changes') return groups.changes(id)
  if (action === 'compact') return quitting ? 'failed' : groups.compact(id)
  if (action === 'halt') return groups.halt(id)
  if (action === 'drop-thing') return quitting ? false : groups.dropThing(id)
  if (action === 'preview') return groups.preview(id)
  if (action === 'open-file') return groups.openFile(id)
  if (action === 'detail') return groups.detail(id)
  if (action === 'stop') return groups.stop(id)
  return refused
})

const speech = new GroupSpeech()
ipcMain.handle('monitor:listen', (event, ...args: unknown[]) => {
  const win = mainWindow
  if (!allowed(event) || !win || quitting || args.length !== 1) return 'failed'
  if (args[0] === 'stop') return speech.stopListening()
  if (args[0] !== 'start') return 'failed'
  return speech.listen((text, done) => {
    if (win === mainWindow && !win.isDestroyed() && !navigating) win.webContents.send('monitor:hearing', text, done)
  })
})

const sessions = new ChatSessions(() => monitor)
const openSession = sessionOpener({ headers: sessions.headers, lookup: id => sessions.lookup(id),
  codexCatalog: async () => monitor?.resumeCatalog('codex'),
  processes: () => sampleProcesses(monitor?.discovered ?? new Map()).catch(() => null),
  openExternal: href => shell.openExternal(href) })
ipcMain.handle('monitor:open-session', async (event, ...args: unknown[]) => {
  const [id, decision] = args
  if (!allowed(event) || args.length > 2 || typeof id !== 'string' || (decision !== undefined && typeof decision !== 'string')) return { ok: false, reason: 'invalid' }
  const result = await openSession(id, decision)
  if (!result.ok && result.reason === 'decision-resolved') showWindow()
  return result
})
const chat = new ChatMonitor(sessions, chatCli, task => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:chat-changed', task)
})
// 退出时等群聊存好中断记录、预览收掉进程组。只有快捷回复需要确认。
const quitTasks = {
  get count() { return chat.count + groups.count + previews.count + committee.count },
  shutdown: () => Promise.all([previews.shutdown(), chat.shutdown(), committee.shutdown().catch(error => console.error('保存立项中断记录失败', error)),
    groups.shutdown().catch(error => console.error('保存项目群中断记录失败', error))]),
}
const allowQuit = chatQuit(quitTasks, () => !chat.count || dialog.showMessageBoxSync({
  type: 'question', message: `还有 ${chat.count} 条快捷回复指令在运行。退出会停下它们，已经改的文件留着。`,
  buttons: ['停下并退出', '取消'], defaultId: 1, cancelId: 1,
}) === 0, () => app.quit())
ipcMain.handle('monitor:chat-state', (event, ...args: unknown[]) => {
  if (!allowed(event)) return null
  if (args.length > 1) throw new Error('invalid')
  return chat.state(args[0])
})
ipcMain.handle('monitor:chat-send', (event, ...args: unknown[]) => {
  if (!allowed(event) || args.length !== 1) return { ok: false, error: 'invalid' }
  return quitting ? { ok: false, error: 'quitting' } : chat.send(args[0])
})
const listingHealth = () => {
  const listing = monitor?.windowListing
  return listing ? { ...listing.health, ...(listing.failed.size && { failedSessionIds: [...listing.failed] }) } : null
}
const listingEncoder = createListingEncoder()
ipcMain.handle('monitor:files', async (event, sessionIds: unknown, background: unknown, known: unknown) => {
  if (!allowed(event) || !monitor) return { files: [], health: null }
  const source = monitor
  const generation = ++scanGeneration
  const current = () => source === monitor && generation === scanGeneration
  const files = await source.windowFiles(new Date(), sessionIds, background === true, current)
  // 健康状态随清单一起回：两者取自同一时刻，页面不再单独来要。
  if (!current()) return { files: [], health: allowed(event) ? listingHealth() : null }
  return listingEncoder.encode(files, allowed(event) ? listingHealth() : null, known)
})
ipcMain.handle('monitor:read', async (event, path: unknown, offset: unknown, max: unknown) => {
  if (!allowed(event) || typeof path !== 'string' || typeof offset !== 'number' || typeof max !== 'number') return null
  return monitor?.readWindow(path, offset, Math.min(max, 1_500_000)) ?? null
})
const denied = { ok: false, error: 'unavailable' } as const
ipcMain.handle('monitor:installations', async event => {
  if (!allowed(event)) return null
  const [harness, assistantExecutable] = await Promise.all([modelSettings.installed(), chatCli.hasAssistantExecutable()])
  return { harness, assistantExecutable }
})
ipcMain.handle('monitor:model-read', event => allowed(event) ? modelSettings.read() : denied)
ipcMain.handle('monitor:model-save', (event, request: unknown) => allowed(event) ? modelSettings.save(request) : denied)
ipcMain.handle('monitor:model-key', (event, request: unknown) => allowed(event) ? modelSettings.key(request) : denied)
ipcMain.handle('monitor:open-external', async (event, href: unknown) => {
  if (!allowed(event) || typeof href !== 'string') return false
  const url = URL.parse(href)
  if (!url || !['http:', 'https:'].includes(url.protocol)) return false
  try { await shell.openExternal(url.href); return true } catch { return false }
})
ipcMain.handle('monitor:attention', async (event, items: unknown, health: unknown, failedSessionIds: unknown, pending: unknown = [], rawCompletions: unknown = [], rawDismissed: unknown = []) => {
  if (!allowed(event)) return false
  if (items === 'focus-subscription' && typeof health === 'boolean') return recovery?.subscription('monitor:focus', health)
  const listing = monitor?.windowListing
  if (!tray || !monitor || !listing || !health || typeof health !== 'object') return false
  const issues = validateTrayIssues(items, listing.logs)
  const failed = validateFailedSessionIds(failedSessionIds, listing.logs, listing.failed)
  const completions = validateCompletions(rawCompletions, listing.logs)
  const dismissed = validateDismissed(rawDismissed)
  if (!issues || !failed || !completions || !dismissed || !Array.isArray(pending) || pending.length > listing.ids.length) return false
  const pendingIds = new Set<unknown>(pending)
  const pendingQuestions = new Set(listing.ids.filter(id => (id.startsWith('codex:') || id.startsWith('claude:')) && pendingIds.has(id)))
  const safe: TrayHealth = { ...listing.health }
  for (const source of attentionSources) {
    if (safe[source] !== 'ok') continue
    const status = (health as Record<string, unknown>)[source]
    if (failed.unavailable.has(source)) safe[source] = 'error'
    else safe[source] = status === 'ok' || status === 'missing' || status === 'error' ? status : 'unchecked'
  }
  const generation = scanGeneration
  const report = ++attentionReport
  const source = monitor
  const disabled = settings.disabled
  const options = settings.options
  const current = () => generation === scanGeneration && report === attentionReport && listing === monitor?.windowListing && disabled === settings.disabled && options === settings.options
  let stale = await source.deferChangedIssues(failed.ids, new Set(issues.map(issue => issue.sessionId)), current)
  if (!current()) return false
  const check = async (id: string) => {
    if (await source.verifyWindowIssue(id, current, true)) return true
    failed.ids.add(id)
    stale = true
    return false
  }
  const deferChanges = () => { stale = source.deferStaleWindowLogs(failed.ids) || stale }
  deferChanges()
  const complete = await tray.update(issues, safe, listing.ids, disabled, failed.ids, pendingQuestions, source.initialRecordChanged,
    { check, current, deferChanges }, completions, dismissed)
  if (!current()) return false
  source.releaseInitialRecords(id => tray!.awaitingBaseline(id))
  return complete && !stale
})
ipcMain.handle('monitor:usage-alerts', (event, ...args: unknown[]) => {
  if (!allowed(event) || !tray || args.length !== 1 || (args[0] !== 'withdraw-stale' && !validUsageAlerts(args[0], Date.now()))) return false
  return tray.reportUsageAlerts(args[0])
})
ipcMain.handle('monitor:usage', async (event, ...args: unknown[]) => {
  if (!allowed(event) || args.length > 1 || (args.length === 1 && args[0] !== 'projects')) return null
  if (args.length) return projectUsage()
  const { widgetReadAt, ...snapshot } = await usage.read(undefined, monitorVisible())
  return snapshot
})
/** 归档的会话也算用量，只读数字和工作目录，不进会话清单。 */
function projectUsage() {
  return usage.projects(async () => {
    const [source, copies] = await Promise.all([
      monitor?.usageLogs((['codex', 'claude'] as const).filter(agent => !settings.disabled.includes(agent))),
      groups.copyOrigins(),
    ])
    return source && { ...source, ...(copies.length && { copies }), antigravity: !settings.disabled.includes('antigravity') }
  })
}
let refreshProcesses = true
ipcMain.handle('monitor:processes', event => {
  if (!allowed(event)) return null
  const refresh = refreshProcesses
  refreshProcesses = false
  return generationProcesses(() => monitor?.discovered, refresh)
})
// No project-wide file API is exposed: details use content already recorded in the logs.

function monitorVisible(): boolean {
  return !screenLocked && !suspended && !!mainWindow?.isVisible() && !mainWindow.isMinimized()
}

function monitorForeground(): boolean {
  return monitorVisible() && !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused()
}

/** 外层动效只在窗口是当前窗口且看得见时播放；锁屏、休眠时窗口可能仍是当前窗口，也要停。 */
function sendForeground(active: boolean): void {
  const win = mainWindow
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  win.webContents.send('monitor:foreground', active && !screenLocked && !suspended && win.isVisible() && win.isFocused() && !win.isMinimized())
}

function sendVisible(shown = true): void {
  const win = mainWindow
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
  const visible = shown && monitorVisible()
  agy.setVisible(visible)
  if (!visible) refreshProcesses = true
  win.webContents.send('monitor:visible', visible)
}

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return
  recovery?.retry()
  if (mainWindow.isMinimized()) mainWindow.restore()
  mainWindow.show(); mainWindow.focus()
}

function createMonitor() {
  return new GenerationMonitor(revoked => {
    if (revoked?.length) {
      usage.resetProjects()
      tray?.changeHomes(revoked, settings.disabled)
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:changed', revoked)
  }, undefined, undefined, undefined, settings.extraCodexHomes,
    () => !!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized() && !screenLocked && !suspended,
    tray)
}

type FocusTarget = { channel: 'monitor:focus'; item: SessionFocus } | { channel: 'monitor:autoloop-focus'; item: number }

function focusWindow(target: FocusTarget): void {
  showWindow()
  recovery?.focus(target)
}

function watchRenderer(win: BrowserWindow) {
  let attempts = 0
  let loaded = false
  let stableTimer: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let hangTimer: ReturnType<typeof setTimeout> | undefined
  const subscriptions = new Set<FocusTarget['channel']>()
  let pendingFocus: FocusTarget | undefined
  let stopped = false
  let disposed = false
  function deliverFocus() {
    if (!pendingFocus || navigating || !subscriptions.has(pendingFocus.channel) || hangTimer !== undefined || timer !== undefined || stopped || disposed) return
    if (pendingFocus.channel === 'monitor:focus') win.webContents.send('monitor:focus', pendingFocus.item)
    else win.webContents.send('monitor:autoloop-focus', pendingFocus.item)
    pendingFocus = undefined
  }
  function cancelHang() {
    clearTimeout(hangTimer)
    hangTimer = undefined
  }
  function waitForStability() {
    clearTimeout(stableTimer)
    if (loaded && attempts && !disposed && !stopped && hangTimer === undefined && timer === undefined) {
      stableTimer = setTimeout(() => { attempts = 0 }, 60_000)
    }
  }
  let loadAttempt = 0
  const invalidateListing = () => {
    scanGeneration++
    monitor?.invalidateWindow()
  }
  win.webContents.on('did-start-navigation', details => {
    if (disposed || !details.isMainFrame || details.isSameDocument) return
    speech.dispose()
    navigating = true
    invalidateListing()
  })
  win.webContents.on('did-navigate', () => {
    if (disposed) return
    navigating = false
    subscriptions.clear()
  })
  const resumeDocument = () => {
    if (!navigating || disposed || win.webContents.mainFrame.url !== rendererUrl) return
    navigating = false
    win.webContents.send('monitor:changed')
    deliverFocus()
  }
  win.webContents.on('did-stop-loading', resumeDocument)
  win.webContents.on('will-navigate', (event, url) => {
    if (url === rendererUrl) return
    event.preventDefault()
    resumeDocument()
  })
  const load = () => {
    loaded = false
    clearTimeout(stableTimer)
    invalidateListing()
    subscriptions.clear()
    const attempt = ++loadAttempt
    void win.loadFile(renderer).catch(() => { if (attempt === loadAttempt && !loaded) schedule() })
  }
  function schedule(): void {
    if (disposed || quitting || stopped || timer !== undefined) return
    if (attempts >= 3) {
      stopped = true
      if (Notification.isSupported()) {
        const notice = new Notification({ title: 'Agent 监控台', body: '窗口多次异常，日志和额度监控已停止。点此重新打开并重试。' })
        notice.on('click', () => { if (!disposed && stopped) showWindow() })
        notice.show()
      }
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      attempts++
      load()
    }, 1000 * 2 ** attempts)
  }
  win.webContents.on('did-finish-load', () => { loaded = true; waitForStability() })
  win.webContents.on('render-process-gone', (_event, details) => {
    speech.dispose()
    loaded = false
    clearTimeout(stableTimer)
    cancelHang()
    invalidateListing()
    subscriptions.clear()
    if (details.reason !== 'clean-exit') schedule()
  })
  win.webContents.on('unresponsive', () => {
    if (disposed || quitting || stopped || timer !== undefined || hangTimer !== undefined) return
    clearTimeout(stableTimer)
    hangTimer = setTimeout(() => {
      hangTimer = undefined
      subscriptions.clear()
      win.webContents.forcefullyCrashRenderer()
    }, 30_000)
  })
  win.webContents.on('responsive', () => {
    if (hangTimer !== undefined) {
      cancelHang()
      waitForStability()
    }
    deliverFocus()
  })
  load()
  return {
    focus(target: FocusTarget) {
      pendingFocus = target
      deliverFocus()
    },
    subscription(channel: FocusTarget['channel'], subscribed: boolean) {
      if (disposed || timer !== undefined || stopped) return false
      if (subscribed) subscriptions.add(channel)
      else subscriptions.delete(channel)
      deliverFocus()
      return true
    },
    retry() {
      if (!stopped || disposed || quitting) return
      stopped = false
      attempts = 0
      load()
    },
    dispose() {
      disposed = true
    invalidateListing()
    navigating = false
    subscriptions.clear()
      cancelHang()
      clearTimeout(stableTimer)
      pendingFocus = undefined
      clearTimeout(timer)
    },
  }
}

function openWindow(showOnReady = true): void {
  mainWindow = new BrowserWindow({ width: 1280, height: 820, minWidth: 390, minHeight: 500, title: 'Agent 监控台', show: false,
    backgroundColor: '#e8e8e7', titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 26, y: 26 },
    webPreferences: { preload: join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true } })
  const win = mainWindow
  const foreground = () => sendForeground(true)
  const background = () => sendForeground(false)
  const shown = () => { foreground(); sendVisible() }
  const hidden = () => { sendVisible(false); background() }
  win.on('blur', background)
  win.on('hide', hidden)
  win.on('minimize', hidden)
  win.on('focus', foreground)
  win.on('show', shown)
  win.on('restore', shown)
  win.webContents.on('did-finish-load', shown)
  const sendFullscreen = () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:fullscreen', mainWindow.isFullScreen()) }
  mainWindow.on('enter-full-screen', sendFullscreen)
  mainWindow.on('leave-full-screen', sendFullscreen)
  mainWindow.webContents.on('did-finish-load', sendFullscreen)
  // Shown after the renderer's first paint, so a dark-theme start never flashes the light backgroundColor.
  if (showOnReady) mainWindow.once('ready-to-show', showWindow)
  previewFrames(win.webContents, rendererUrl, running, (processId, routingId) => webFrameMain.fromId(processId, routingId))
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  monitor = createMonitor()
  mainWindow.on('close', event => {
    if (quitting) { speech.dispose(); return }
    // 窗口藏起来或等确认退出时页面还在：让录音照常收尾，不然再打开时一直显示在录音；真关掉时 closed 里再丢弃。
    speech.end()
    if (tray && !settings.disabled.includes('keepInTray')) { event.preventDefault(); mainWindow?.hide() }
    else if (quitTasks.count) { event.preventDefault(); app.quit() }
  })
  mainWindow.on('closed', () => { speech.dispose(); recovery?.dispose(); recovery = undefined; monitor?.close(); monitor = undefined; mainWindow = undefined })
  recovery = watchRenderer(win)
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  previews.recover()
  app.on('session-created', current => secureSession(current, allowsPreview))
  settings.loadCodexHomes()
  app.on('second-instance', showWindow)
  void app.whenReady().then(() => {
    screenLocked = powerMonitor.getSystemIdleState(1) === 'locked'
    powerMonitor.on('lock-screen', () => { screenLocked = true; sendVisible(); sendForeground(false) })
    powerMonitor.on('unlock-screen', () => { screenLocked = false; sendForeground(true); sendVisible(); void groups.tick() })
    powerMonitor.on('suspend', () => { suspended = true; sendVisible(); sendForeground(false) })
    powerMonitor.on('resume', () => { suspended = false; sendForeground(true); sendVisible(); void groups.tick() })
    session.defaultSession.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: /^(?:https?|wss?):/iu.test(details.url) && !explainer.allowsRequest(details) && !allowsPreview(details) }))
    let launchHidden = false
    try {
      tray = new MonitorTray(join(__dirname, 'tray-icon.png'), showWindow, item => focusWindow({ channel: 'monitor:focus', item }), () => app.quit(),
        item => focusWindow({ channel: 'monitor:autoloop-focus', item }), openSession, monitorForeground, key => groups.focus(key))
      try { launchHidden = !!app.getLoginItemSettings().wasOpenedAtLogin } catch { launchHidden = false }
    } catch { /* no tray: window close remains a normal quit */ }
    tray?.applySettings(settings.disabled, settings.options)
    autoloop.start()
    void committee.initialize().catch(() => {}).then(() => groups.resume()).catch(() => {})
    openWindow(!launchHidden)
    void settings.refreshCodexHomes(() => !quitting)
    app.on('activate', () => { if (!mainWindow) openWindow(); else showWindow() })
  })
  app.on('before-quit', event => {
    if (!allowQuit(event)) return
    quitting = true
    void committee.shutdown().catch(() => {})
    groups.stopAutomations()
    speech.dispose()
    recovery?.dispose()
    monitor?.close()
    codexBar.dispose()
    autoloop.stop(); tray?.dispose(); void usage.close()
  })
  app.on('window-all-closed', () => app.quit())
}
