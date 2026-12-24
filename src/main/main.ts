import { app, BrowserWindow, dialog, ipcMain, nativeImage, Notification, powerMonitor, session, shell, webFrameMain } from 'electron'
import { execFile } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify, types } from 'node:util'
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
import { maxGroupFiles, type GroupSay, type GroupsSnapshot } from '../shared/dispatch.ts'
import { doubtful, recoveredText } from '../shared/project.ts'
import { firstSentence } from '../renderer/workbench/monitor/dispatch-view.ts'
import { Dispatch } from './dispatch.ts'
import { validBook } from './acceptance.ts'
import { validDraft, validSchedule } from './automations.ts'
import { commands, environment, line } from './changes.ts'
import { Previews } from './preview.ts'
import { previewFrames, previewRequest, secureSession } from './preview-frame.ts'
import { Groups, renderPreviewImage, type GroupAttachInput } from './groups.ts'
import { GroupSpeech } from './group-speech.ts'
import { Committee, validCase } from './committee.ts'
import { committeeFocus } from '../shared/committee.ts'
import { Roles } from './roles.ts'
import { showNotice } from './notice.ts'
import { ClaudeProjects } from './claude-projects.ts'
import { DraftStore } from './draft-store.ts'
import { sendLetter } from './letters.ts'
import { Limits } from './limits.ts'
import { commandParts } from './observed-command.ts'
import { openable } from './openable.ts'
import { ProjectChecks } from './project-check.ts'
import { ProjectCalls } from './project-ipc.ts'
import { Stages } from './project-stage.ts'
import { ProjectStore } from './project-store.ts'
import { RecordBackup, type BackupResult } from './record-backup.ts'
import { Releases } from './release.ts'
import { Reminders } from './reminders.ts'
import { SiteWatch } from './site-watch.ts'
import { dependencies } from './things.ts'
import { recordWrites } from './write-gate.ts'

app.setName('Agent 监控台')
// 网站在答复里带几个响应头，就能让监控台去访问它指定的别处，拦请求的地方看不到。disable-features 只能有这一句，要加别的用逗号接在后面。
app.commandLine.appendSwitch('disable-features', 'Reporting,NetworkErrorLogging')
app.commandLine.appendSwitch('disable-quic')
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
/** 他已经定了要退出，正在等手上的事收尾。 */
let leaving = false
const left = new AbortController()
/** 恢复备份以后自己重开，不再问要不要退出。 */
let restarting = false
/** 群、立项、草稿这些记录能不能读：每次打开先做完备份和恢复。恢复到一半停住时是 false，这次打开就都不碰。 */
const records = Promise.withResolvers<boolean>()
let readable = false, halted = false
/** 上次没做完的上线查清楚了没有。查清以前，记录里的「正在上线」不算数。 */
const settled = Promise.withResolvers<void>()
let known = false
let reminding: { timer: NodeJS.Timeout; busy?: true; again?: true } | undefined
let backingUp: NodeJS.Timeout | undefined
const allowed = (event: Electron.IpcMainInvokeEvent): boolean =>
  !navigating && mainWindow !== undefined && event.sender === mainWindow.webContents && event.senderFrame === mainWindow.webContents.mainFrame && event.senderFrame.url === rendererUrl

const settings = registerMonitorSettings(allowed, () => tray, (revoked, added) => {
  scanGeneration++
  monitor?.invalidateWindow()
  monitor?.setExtraHomes(settings.extraCodexHomes)
  usage.resetProjects()
  tray?.changeHomes(revoked, settings.disabled, added)
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:changed', revoked)
}, (key, on) => {
  if (on) { if (key === 'claude') groups.opened(); return }
  if (key === 'antigravity') { void agy.cancel(); void roles.cancel() }
  if (key === 'claude') groups.closeIdle()
})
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

const dispatch = new Dispatch({ disabled: () => settings.disabled, stopsFile: join(app.getPath('userData'), 'groups', 'stopped-runs') })
const roles = new Roles(homedir(), () => settings.disabled, controller => runAgy(chatCli, ['models'], controller))
/** 弹一条系统提醒，点了就回到那个群或那份立项书。 */
function notice(title: string, body: string, key?: string) {
  if (Notification.isSupported()) showNotice({ title, body }, () => { if (key) groups.focus(key); showWindow() })
}
const root = app.getPath('userData')
const projectStore = new ProjectStore(root)
const drafts = new DraftStore(root)
const backup = new RecordBackup({
  root, copies: join(homedir(), '.agent-monitor', 'copies'), app: app.getVersion(), now: Date.now,
  // 同一块磁盘上只记一笔，不真的再占一份空间。
  clone: (from, to) => promisify(execFile)('/bin/cp', ['-cRp', from, to]),
  still: copy => recordWrites.still(copy),
  rules: { acceptance: validBook, automations: validSchedule, committee: validCase },
})
const checks = new ProjectChecks({ root, home: homedir(), store: projectStore, environment: async () => chatCli.environment('claude', await chatCli.root('claude')) })
const limits = new Limits({ store: projectStore, now: Date.now, usage: (group, task) => groups.used(group, task), changed: projectChanged })
const watch: SiteWatch = new SiteWatch({
  store: projectStore, keys: () => committee.projectKeys(), recoveredText,
  // 网站打不开，夜里也要让他知道，不进等他定的那份名单。
  remind(key, text) {
    if (settings.disabled.includes('error') || monitorForeground()) return
    void groups.project(key).catch(() => undefined).then(project => notice(`${project?.name ?? '项目'}：网站打不开`, text, key))
  },
  post: (key, text) => void groups.note(key, text).catch(() => {}),
  changed: projectChanged,
})
const releases: Releases = new Releases({
  // 用到时再取：第一次打开时这个文件夹还没建。
  get root() { return realpathSync(root) },
  home: homedir(), store: projectStore, now: Date.now,
  projects: async () => committee.projectKeys(),
  project: async key => committee.projectKeys().includes(key) ? await groups.project(key) ?? null : null,
  unmet: key => stages.unmet(key),
  environment: () => chatCli.terminalEnvironment(),
  check: (project, sha, run) => checks.check(project, sha, run, left.signal),
  reach: key => watch.reach(key),
  dependencies: (from, copy, git) => dependencies({ root: from, copy }, git),
  split: commandParts, changed: projectChanged,
})
const groups: Groups = new Groups({
  checks, projectStore, releases, drafts, limits,
  stages: { tick: key => stages.tick(key), interrupt: key => stages.interrupt(key), halt: key => stages.halt(key) },
  skipped: () => backup.skipped(), restored: key => backup.restored(key),
  projectChanged, snapshot: async key => known ? calls.snapshot(key) : undefined,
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
  onChange: key => {
    if (mainWindow && !mainWindow.isDestroyed() && !navigating) mainWindow.webContents.send('monitor:group-changed', key)
  },
  onAsks(asks) {
    tray?.setGroupAsks(asks.map(ask => ({ ...ask, text: firstSentence(ask.text) })))
    remindNew('asks', asks)
  },
  notify(key, name, message, listed) {
    // 等他处理的归提醒名单，在那边统一弹，这里再弹就是两次。名单关着时，做完了的照旧在这里弹。
    if (message.kind === 'ask') return
    // 名单马上看一遍：窗口就在他眼前的，当场算提醒过；不在的现在就弹，不等下一分钟。
    if (listed && !settings.disabled.includes('approval')) { void remind(); return }
    // 跟总览的提醒用同一组开关：出错、用量、做完了。
    const off = message.over ? !settings.options.quota : message.kind === 'failed' ? settings.disabled.includes('error') : !settings.options.done
    if (off || monitorForeground()) return
    notice(message.over ? `${name}：用量超线` : message.kind === 'failed' ? `${name}：出错停下了` : message.kind === 'status' ? `${name}：自动开工` : `${name}：做完了`, message.text.slice(0, 160), key)
  },
})
const committee = new Committee({
  home: homedir(), store: join(app.getPath('userData'), 'committee'), cli: chatCli, roles, groups, disabled: () => settings.disabled,
  quotas: async () => agentQuotas(await usage.read(undefined, false), Date.now(), 'Gemini'),
  folders: async () => groups.folders(),
  changed() {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:committee-changed')
    remindNew('cases', showCases())
  },
  notify(id, kind, title, body, listed) {
    // 等他接着做的由提醒名单弹，这里再弹就是两次。名单关着时，出错的照旧在这里弹。
    if (listed && !settings.disabled.includes('approval')) return
    if ((kind === 'done' ? !settings.options.done : settings.disabled.includes(kind)) || monitorForeground()) return
    notice(title, body, kind === 'done' ? id : committeeFocus + id)
  },
})
/** 立项里等他动手的几条交给菜单栏，和提醒用同一份。 */
function showCases() {
  const waiting = committee.waiting()
  tray?.setCases(waiting)
  return waiting
}
const stages: Stages = new Stages({ committee, groups: groups.stage, home: homedir(), changed: projectChanged, online, check: checkNow, limits: key => limits.view(key),
  allow: (key, task) => limits.allow(key, task === undefined ? undefined : { id: task }, 'check') })
/** 现在的内容在不在线上，还差几处没上。项目没写上线的步骤，或者记录读不出来，就没有这一样。 */
async function online(key: string) {
  const [written, release] = await Promise.all([releases.commands(key), releases.read(key)])
  if (written.state !== 'ok' || !written.commands.release || !release || 'state' in release) return
  return { live: release.live !== undefined && !release.pending && !doubtful(release), pending: release.pending }
}
/** 核对阶段以前，先把他同意过的自动检查跑一遍。只认对着现在的内容查出来的：还有没提交的改动时，查的就不是他看到的那一份。 */
async function checkNow(key: string, signal: AbortSignal) {
  const [project, read] = await Promise.all([groups.project(key), projectStore.read(key, 'settings')])
  const run = read.state === 'ok' ? read.value.commands?.check?.run : undefined
  if (!project || !run) return
  const git = commands(project.dir, await environment(homedir()), signal)
  const [head, changes] = await Promise.all([git(['rev-parse', '--verify', 'HEAD^{commit}']), git(['status', '--porcelain', '--', '.'])]).catch(() => [])
  if (!head || changes) return
  const result = await checks.check({ key, dir: project.dir }, line(head), run, signal)
  return result.state === 'passed' || result.state === 'failed' ? { command: run, passed: result.state === 'passed', text: result.tail, at: result.at } : undefined
}
const reminders = new Reminders({
  store: projectStore, now: Date.now, on: () => !settings.disabled.includes('approval'), front: monitorForeground,
  show: ({ title, body, key }) => notice(title, body, key),
})
/** 把现在还等他定的都报一遍。群那边没读全时，读到的照常提醒。 */
async function remind() {
  if (!reminding || settings.disabled.includes('claude')) return
  if (reminding.busy) { reminding.again = true; return }
  reminding.busy = true
  try {
    const waiting = await groups.waiting()
    await reminders.tick([...waiting?.rows ?? [], ...committee.waiting()], waiting?.whole ?? false, waiting?.unsure)
  } catch (error) { console.error('等你确认的事没提醒成', error) }
  const again = reminding?.again
  if (reminding) { delete reminding.busy; delete reminding.again }
  if (again) void remind()
}
const listed = { asks: '', cases: '' }
/** 等他定的多了或少了，马上看一遍，不等下一分钟。 */
function remindNew(from: keyof typeof listed, waiting: readonly { id: string }[]) {
  const ids = waiting.map(({ id }) => id).join('\n')
  if (listed[from] === ids) return
  listed[from] = ids
  void remind()
}
/** 群顶部那一条、项目那一页要重新取。 */
function projectChanged(key: string) {
  if (mainWindow && !mainWindow.isDestroyed() && !navigating) mainWindow.webContents.send('monitor:project-changed', key)
  void groups.publishAsks().catch(() => {})
}
const calls = new ProjectCalls({
  store: projectStore, stages, releases, watch, limits, drafts, backup,
  project: key => groups.project(key), founded: key => committee.projectKeys().includes(key),
  acceptanceBroken: async key => (await groups.stage.book(key)).broken, rulesBroken: async key => await groups.rules(key) === null, councilBroken: key => committee.broken(key),
  mergeCheck: key => groups.mergeCheck(key), stopMergeCheck: key => groups.stopMergeCheck(key), mergeCommands: key => groups.mergeCommands(key),
  investigate: (key, text, id) => groups.openThing(key, text, [], true, '', id, 'investigate'), arrived: id => groups.arrived(id), going: thing => groups.going(thing),
  raised: key => void groups.raised(key).catch(() => {}),
  decided: (key, question, choice) => groups.stage.decided(key, question, choice),
  async busy() {
    return [...new Set([...await groups.working(), ...(await releasing()).map(one => one.name ?? `正在${one.back ? '退回' : one.site ? '上线' : '交付'}的项目`), ...committee.working(), ...(chat.count ? ['快捷回复'] : [])])]
  },
  async openFile(path) {
    if (openable(path)) return await shell.openPath(path) === ''
    shell.showItemInFolder(path)
    return true
  },
  openSite: url => shell.openExternal(url).then(() => true, () => false),
  restart() { restarting = true; app.relaunch(); app.quit() },
  changed: projectChanged, now: Date.now,
})
const previews = new Previews({
  store: join(app.getPath('userData'), 'preview-processes'), home: homedir(),
  directory: key => groups.previewDirectory(key),
  environment: async () => {
    await chatCli.refreshShellEnvironment()
    return chatCli.environment('claude', await chatCli.root('claude'))
  },
  imageFromPng: bytes => nativeImage.createFromBuffer(bytes),
  window: () => mainWindow, openPath: path => shell.openPath(path), showItemInFolder: path => shell.showItemInFolder(path),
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

/** 一句话的编号由界面定，重发时靠它认出是同一句。只收随机编号那一种写法，别的写法另有用处。 */
const letterNumber = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(value)

/**
 * 他写的字：一打开就要能读能存，不等上次的上线查清楚；退出途中也照样存。
 * 没发成的放回输入框、存上以后清掉原来那份，也算在里面，不然重开后有两份一样的。
 */
const words = new Set(['project-drafts', 'project-notes', 'project-draft-save', 'project-note-save', 'project-letter-clear'])

ipcMain.handle('monitor:dispatch', async (event, ...args: unknown[]) => {
  const [action, id, text, ask, files, look, named, task, number] = args
  if (typeof action === 'string' && action.startsWith('project-')) {
    const closed = () => (quitting || leaving) && !words.has(action)
    if (!allowed(event) || closed() || settings.disabled.includes('claude') || !await records.promise) return calls.refused(action)
    if (!words.has(action)) await settled.promise
    return closed() ? calls.refused(action) : calls.call(action, args.slice(1))
  }
  if (typeof action === 'string' && action.startsWith('committee-')) {
    const denied = action === 'committee-attach' ? 'failed' : action === 'committee-read' || action === 'committee-begin' ? null
      : action === 'committee-check-name' ? 'taken' : false
    if (!allowed(event) || quitting || settings.disabled.includes('claude') || !await records.promise) return denied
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
  // 恢复备份的几秒里、恢复到一半停住时，也让他看得到「调度」，页面上写清楚在做什么。
  if (action === 'groups' && args.length === 1 && !settings.disabled.includes('claude') && (halted || backup.restoring)) return { at: Date.now(), groups: [], registry: halted ? 'halted' : 'restoring' } satisfies GroupsSnapshot
  if (!await records.promise) return refused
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
  // 正在上线的项目不能提交、不能合回。上次的上线查清楚以前还不知道是哪几个，先等着。
  if (action === 'commit-changes' || action === 'merge-thing') await settled.promise
  if (action === 'commit-changes') {
    const [, , place, paths, stamp, message] = args
    return !quitting && args.length === 6 && typeof place === 'string' && Array.isArray(paths) && paths.length > 0 &&
      paths.length <= maxChangeFiles && [...paths].every(path => typeof path === 'string') && typeof stamp === 'string' &&
      typeof message === 'string' ? groups.commitChanges(id, place, paths, stamp, message) : refused
  }
  if (action === 'open-thing') {
    const [, , words, files, look, named, number] = args
    const validFiles = files === undefined || (Array.isArray(files) && files.length <= maxGroupFiles && files.every(item => typeof item === 'string'))
    if (quitting || leaving || args.length > 7 || typeof words !== 'string' || !validFiles || !(look === undefined || typeof look === 'boolean') || !(named === undefined || typeof named === 'string')) return refused
    if (number === undefined) return groups.openThing(id, words, files, look, named)
    const letter = letterNumber(number) && await groups.letter(id, files)
    if (!letter) return refused
    const answer = await sendLetter({ id: number, ...letter, key: id, text: words, at: Date.now(), apart: true, ...(look && { look }), ...(named !== undefined && { named }) },
      { drafts, groups, hand: () => groups.openThing(id, words, files, look, named, number), taken: ({ state }) => state === 'ok',
        // 副本要建一会儿，界面不等它；第一句真的进了群，原话才能清掉。
        later: { arrived: () => groups.arrived(number), settled: () => projectChanged(letter.root) } })
    return answer === 'unsaved' ? refused : answer
  }
  if (action === 'merge-thing') {
    const [, , stamp, message, secrets, agreed] = args
    const validAgreed = agreed === undefined || (typeof agreed === 'object' && agreed !== null && Object.entries(agreed).every(([name, value]) => name === 'unchecked' || name === 'former' ? value === true : (name === 'left' || name === 'stray' || name === 'branch') && typeof value === 'string'))
    return !quitting && args.length <= 6 && typeof stamp === 'string' && typeof message === 'string' && (secrets === undefined || typeof secrets === 'boolean') && validAgreed ? groups.mergeThing(id, stamp, message, secrets, agreed) : refused
  }
  if (action === 'drop-thing') {
    const [, , agreed] = args
    return args.length <= 3 && (agreed === undefined || typeof agreed === 'string') ? !quitting && groups.dropThing(id, agreed) : refused
  }
  if (action === 'say') {
    const validFiles = files === undefined || (Array.isArray(files) && files.length <= maxGroupFiles && files.every(item => typeof item === 'string'))
    const validTask = task === undefined || (typeof task === 'string' && task.length <= 100 && !task.includes('\0'))
    if (quitting || leaving || args.length > 9 || typeof text !== 'string' || !(named === undefined || typeof named === 'string') || !(ask === undefined || typeof ask === 'string') || !validFiles || !(look === undefined || typeof look === 'boolean') || !validTask) return refused
    if (number === undefined) return groups.say(id, text, ask, files, look, named, undefined, task)
    // 回答拍板的不留着重发：等他再看到时，那道题可能已经过期。
    const letter = ask === undefined && letterNumber(number) && await groups.letter(id, files)
    if (!letter) return refused
    const answer = await sendLetter<GroupSay>({ id: number, ...letter, key: id, text, at: Date.now(), ...(task !== undefined && { task }), ...(look && { look }), ...(named !== undefined && { named }) },
      { drafts, groups, hand: () => groups.say(id, text, undefined, files, look, named, number, task), taken: answer => answer === 'ok', already: 'ok' })
    return answer === 'unsaved' ? refused : answer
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
// 退出时等群聊存好中断记录、正在进行的提交和合回收尾、预览收掉进程组、他写的字存完。正在上线的不停，停在半路更糟。
const quitTasks = {
  get count() { return chat.count + groups.count + previews.count + committee.count + stages.count + releases.count + drafts.count },
  async shutdown() {
    leaving = true
    left.abort()
    // 记录还没打开，或者恢复到一半停住了：什么都没动过，不能再去写。
    const saved = async (work: () => Promise<unknown>, what: string) => { if (readable) await work().catch(error => console.error(what, error)) }
    // 核对写在群前面，两个同时停：先停住，群收尾时又有动静也不会再核对一次；正在下达的那句又要等群停了才有结果，一先一后会退不出去。
    await Promise.all([saved(() => stages.shutdown(), '停下阶段核对失败'), previews.shutdown(), chat.shutdown(), saved(() => committee.shutdown(), '保存立项中断记录失败'), saved(() => groups.shutdown(), '保存项目群中断记录失败')])
    await saved(() => drafts.flush(), '保存草稿失败')
  },
}
const allowQuit = chatQuit(quitTasks, () => {
  if (restarting) return true
  if (chat.count && dialog.showMessageBoxSync({
    type: 'question', message: `还有 ${chat.count} 条快捷回复指令在运行。退出会停下它们，已经改的文件留着。`,
    buttons: ['停下并退出', '取消'], defaultId: 1, cancelId: 1,
  }) !== 0) return false
  if (stages.count && dialog.showMessageBoxSync({
    type: 'question', message: '正在对照标准核对这一阶段，或正在下达下一阶段，要退出吗？',
    detail: '退出会停下，重开以后再点一次「重新核对」或「开始」。',
    buttons: ['停下并退出', '取消'], defaultId: 1, cancelId: 1,
  }) !== 0) return false
  return !releases.count || leaveReleasing()
}, () => app.quit())
/** 正在上线、退回的是哪几个项目。 */
const releasing = () => Promise.all(committee.projectKeys().filter(key => releases.busy(key)).map(async key => {
  const [project, records, settings] = await Promise.all([groups.project(key).catch(() => undefined), projectStore.read(key, 'releases'), projectStore.read(key, 'settings')])
  return { key, name: project?.name, back: records.state === 'ok' && records.value.releases.at(-1)?.kind === 'rollback', site: settings.state === 'ok' && settings.value.site !== undefined }
}))
/** 退出停不下已经在跑的步骤，只是监控台看不到结果了；还没开始跑的，退出就不做了。所以先问一句。 */
async function leaveReleasing() {
  // 读完再看开始了没有，紧接着就问：问着的时候不会往下走，说的和实际对得上。
  const going = (await releasing()).map(one => ({ ...one, called: one.name === undefined ? '有个项目' : `「${one.name}」`, does: one.back ? '退回' : one.site ? '上线' : '交付', begun: releases.begun(one.key) }))
  const ran = going.filter(one => one.begun), early = going.filter(one => !one.begun), who = (some: typeof going) => ran.length && early.length ? some.map(one => one.called).join('、') + '：' : ''
  if (going.length && dialog.showMessageBoxSync({
    type: 'question', message: `${going.map(({ called, does, begun }) => `${called}正在${begun ? '' : '准备'}${does}`).join('，')}，要退出吗？`,
    detail: (ran.length ? `${who(ran)}退出后${ran.length > 1 ? '它们' : '它'}会自己接着跑完，但监控台看不到结果，下次打开要你${ran.every(one => one.site) ? '去网站上' : '自己'}看一眼。` : '')
      + (early.length ? `${who(early)}还在准备，什么都还没有动，退出就不${early.length > 1 ? '做' : early[0]!.does}了。` : ''),
    buttons: ['等它做完', '还是退出'], defaultId: 0, cancelId: 0,
  }) !== 1) return false
  // 收尾要几秒，不叫停的话这几秒里准备好了照样会开始。
  for (const { key } of early) void releases.stop(key)
  return true
}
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
      records.promise.then(ok => ok ? groups.copyOrigins() : []),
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
        showNotice({ title: 'Agent 监控台', body: '窗口多次异常，日志和额度监控已停止。点此重新打开并重试。' },
          () => { if (!disposed && stopped) showWindow() })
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

function backedUp(result: BackupResult | undefined) {
  if (result?.tell) notice('Agent 监控台', result.state === 'failed' ? `今天没备份成：${result.why}。以前的都还在。` : `${result.broken!.join('、')}读不出来，别的都备份好了。`)
}
/** 读任何记录以前，先把上次没做完的恢复做完，再做今天的备份；随后各处按先后接着上次的往下走。 */
async function openRecords() {
  const { restore, backup: saved } = await backup.beforeStart()
  if (restore && restore.state !== 'ok') notice('Agent 监控台', restore.why)
  if (restore?.state === 'stuck') { halted = true; return records.resolve(false) }
  backedUp(saved)
  readable = true
  records.resolve(true)
  // 页面上写着「正在恢复记录」的，马上换成真的。
  if (restore && mainWindow && !mainWindow.isDestroyed() && !navigating) mainWindow.webContents.send('monitor:group-changed', '')
  const quietly = (work: Promise<unknown>, what: string) => work.catch(error => console.error(what, error))
  await quietly(committee.initialize(), '读立项记录失败')
  showCases()
  await quietly(releases.recover(), '查上次的上线失败')
  known = true
  settled.resolve()
  // 上次没清完的检查副本可能很大，慢慢清，不让他等。中途退出，下次打开再清。
  void quietly(checks.clean(), '清理检查用的副本失败')
  // 留下的 Claude 还活着就可能刚好读到那句，先停掉再查。
  await quietly(groups.stopLeft(), '停掉上次留下的 Claude 失败')
  await quietly(drafts.settle(letter => groups.delivered(letter)), '查上次没发出去的话失败')
  // 刚打开就退出：不再替他接着干活，也不留计时器。
  const over = () => quitting || leaving
  if (over()) return
  await quietly(groups.resume(), '接着上次的群聊失败')
  await Promise.all(committee.projectKeys().map(key => stages.tick(key)))
  if (over()) return
  reminding = { timer: setInterval(() => void remind(), 60_000) }
  void remind()
  backingUp = setInterval(() => void backup.daily().then(backedUp), 3_600_000)
  watch.start()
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
    powerMonitor.on('unlock-screen', () => { screenLocked = false; sendForeground(true); sendVisible(); if (readable) void groups.tick(); void remind() })
    powerMonitor.on('suspend', () => { suspended = true; sendVisible(); sendForeground(false) })
    powerMonitor.on('resume', () => {
      suspended = false; sendForeground(true); sendVisible()
      if (readable) void groups.tick()
      void remind()
      watch.wake()
      if (backingUp) void backup.daily().then(backedUp)
    })
    session.defaultSession.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: /^(?:https?|wss?):/iu.test(details.url) && !explainer.allowsRequest(details) && !allowsPreview(details) && !watch.allowsRequest(details) }))
    let launchHidden = false
    try {
      tray = new MonitorTray(join(__dirname, 'tray-icon.png'), showWindow, item => focusWindow({ channel: 'monitor:focus', item }), () => app.quit(),
        item => focusWindow({ channel: 'monitor:autoloop-focus', item }), openSession, monitorForeground, key => groups.focus(key))
      try { launchHidden = !!app.getLoginItemSettings().wasOpenedAtLogin } catch { launchHidden = false }
    } catch { /* no tray: window close remains a normal quit */ }
    tray?.applySettings(settings.disabled, settings.options)
    autoloop.start()
    openWindow(!launchHidden)
    void openRecords()
    void settings.refreshCodexHomes(() => !quitting)
    app.on('activate', () => { if (!mainWindow) openWindow(); else showWindow() })
  })
  app.on('before-quit', event => {
    // 等草稿存完会再退一次，收尾只做一遍。
    if (!allowQuit(event) || quitting) return
    quitting = true
    left.abort()
    clearInterval(reminding?.timer); clearInterval(backingUp)
    reminding = undefined
    watch.stop()
    if (readable) void committee.shutdown().catch(() => {})
    groups.stopAutomations()
    speech.dispose()
    recovery?.dispose()
    monitor?.close()
    codexBar.dispose()
    autoloop.stop(); tray?.dispose(); void usage.close()
  })
  // 关窗时页面会把他刚写的字再存一次，等存完再真的退。
  app.on('will-quit', event => {
    if (!drafts.count) return
    event.preventDefault()
    void drafts.flush().catch(error => console.error('保存草稿失败', error)).then(() => app.quit())
  })
  app.on('window-all-closed', () => app.quit())
}
