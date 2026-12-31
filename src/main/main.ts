import { app, BrowserWindow, dialog, ipcMain, Notification, powerMonitor, session, shell } from 'electron'
import { execFile } from 'node:child_process'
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
import { DispatchUsageReader } from './dispatch-usage.ts'
import { CodexBarRecovery } from './codexbar-recovery.ts'
import { attentionSources, type SessionFocus } from '../shared/native-decision.ts'
import { MonitorTray, registerMonitorSettings, validateCompletions, validateDismissed, validateFailedSessionIds, validateTrayIssues, writeSettings, type TrayHealth } from './monitor-tray.ts'
import { createModelSettings } from './model-settings.ts'
import { createExplainKeys } from './explain-key.ts'
import { createExplainer } from './explain.ts'
import { ChatMonitor, chatQuit } from './chat.ts'
import { ChatCli } from './chat-cli.ts'
import { sessionOpener } from './open-session.ts'
import { sampleProcesses } from './generation-processes.ts'
import { ChatSessions } from './chat-sessions.ts'
import { FloatBar } from './float.ts'
import { floatSupported } from './float-work.ts'
import { AutoloopMonitor } from './autoloop.ts'
import { createListingEncoder } from './listing-delta.ts'
import { maxGroupFileBytes } from '../shared/dispatch.ts'
import type { GroupAttachInput } from './committee-files.ts'
import { record } from './committee-proposal.ts'
import { copyOriginsOf, type CopyOrigin } from './log-usage.ts'
import { readIndex, readRecord, validBook, validSchedule } from './record-quiet.ts'
import { GroupSpeech } from './group-speech.ts'
import { Committee, validCase } from './committee.ts'
import { committeeFocus } from '../shared/committee.ts'
import { Roles } from './roles.ts'
import { DailyPlans } from './daily-plan.ts'
import { dailyFocus } from '../shared/daily-plan.ts'
import { showNotice } from './notice.ts'
import { DraftStore, isNotePlace } from './draft-store.ts'
import { ProjectStore } from './project-store.ts'
import { RecordBackup, type BackupResult } from './record-backup.ts'
import { Reminders } from './reminders.ts'
import { recordWrites } from './write-gate.ts'
import { TroubleLog, type Trouble } from './trouble.ts'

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
/** 恢复备份以后自己重开，不再问要不要退出。 */
let restarting = false
/** 正在核对要恢复的那份备份。这时到点的回复先不发，卡片还在。 */
let checking = false
/** 立项、草稿这些记录能不能读：每次打开先做完备份和恢复。恢复到一半停住时是 false，这次打开就都不碰。 */
const records = Promise.withResolvers<boolean>()
let readable = false, halted = false
let reminding: { timer: NodeJS.Timeout; busy?: true; again?: true } | undefined
let backingUp: NodeJS.Timeout | undefined
let trouble: TroubleLog | undefined
const recordTrouble = (where: Trouble['where'], ...parts: unknown[]) => {
  try { trouble?.add(where, ...parts) } catch { /* 记不下来就不记。 */ }
}
const reportBackgroundTrouble = (...parts: unknown[]) => recordTrouble('后台', ...parts)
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
  if (!on && key === 'antigravity') { void agy.cancel(); void roles.cancel() }
  if (!attentionSources.some(agent => agent === key)) return
  // 开关一家助手：正在统计的停下，按现在开着的几家重算，关掉的不再读完，打开的不漏掉。
  usage.resetProjects(key === 'codex')
  // 也会影响立项能不能用、谁能上岗，调度页要跟着变。
  mainWindow?.webContents.send('monitor:committee-changed')
}, showFloat)
/** 桌面浮标：看 Claude 把活派给谁、谁交回来了。 */
let floatBar: FloatBar | undefined
function showFloat(on: boolean) {
  if (!floatBar) return
  if (on) try { floatBar.show() } catch (error) { dropFloat(error) }
  else floatBar.close(true)
  tray?.refreshFloat()
}
/** 浮标用不了：收掉它，菜单栏接着写等着处理的数，设置里也不再给开关。 */
function dropFloat(error?: unknown) {
  if (error !== undefined) reportBackgroundTrouble('浮标没建成', error)
  floatBar?.close()
  floatBar = undefined
  settings.dropFloat()
  tray?.attachFloat(undefined)
  settingsChanged()
}
/** 在菜单栏、浮标上开关：存不上就说一声，两处的勾都按实际的来。 */
function toggleFloat(on: boolean) {
  try { settings.setFloat(on) } catch (error) {
    reportBackgroundTrouble('浮标开关没存上', error)
    tray?.refreshFloat()
    void dialog.showMessageBox({ type: 'info', message: on ? '浮标没能显示' : '浮标没能隐藏', detail: '这个设置没存上，可能是磁盘满了或没有写入权限。处理好后再点一次。', buttons: ['好'] })
  }
  settingsChanged()
}
/** 设置页开着时跟上别处改的开关。 */
function settingsChanged() { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:settings-changed') }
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
const dispatchUsage = new DispatchUsageReader(homedir(), () => settings.extraCodexHomes, () => !settings.disabled.includes('codex'))
const usage = new MonitorUsageReader(join(__dirname, 'monitor-usage-worker.cjs'), homedir(), undefined, codexBar.observe.bind(codexBar), agy, reportBackgroundTrouble, dispatchUsage)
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
  allowed(event) && !checking && !restarting ? autoloop.answer(id, choice, text, serviceId, version, digest) : { ok: false, reason: 'unavailable' } as const)

const roles = new Roles(homedir(), () => settings.disabled, controller => quitting ? Promise.resolve(undefined) : runAgy(chatCli, ['models'], controller))
const dailyPlans = new DailyPlans(homedir(), chatCli, () => settings.disabled.includes('antigravity'))
/** 弹一条系统提醒，点了就回到那份立项书。 */
function notice(title: string, body: string, key?: string) {
  if (Notification.isSupported()) showNotice({ title, body }, () => { if (key) focusCommittee(key); else showWindow() })
}
const root = app.getPath('userData')
const projectStore = new ProjectStore(root)
const drafts = new DraftStore(root, reportBackgroundTrouble)
const backup = new RecordBackup({
  root, copies: join(homedir(), '.agent-monitor', 'copies'), app: app.getVersion(), now: Date.now,
  // 同一块磁盘上只记一笔，不真的再占一份空间。
  clone: (from, to) => promisify(execFile)('/bin/cp', ['-cRp', from, to]),
  still: copy => recordWrites.still(copy),
  rules: { acceptance: validBook, automations: validSchedule, committee: validCase },
})
const accepting = () => !halted && !backup.restoring && !quitting && !leaving && !restarting
const committee = new Committee({
  sensitiveWords: () => settings.currentExplain().sensitiveWords,
  home: homedir(), store: join(app.getPath('userData'), 'committee'), cli: chatCli, roles, disabled: () => settings.disabled,
  quotas: async () => agentQuotas(await usage.read(undefined, false), Date.now(), 'Gemini'),
  folders: () => sessions.folders(),
  async findSession(dir, refresh, since) {
    const match = await sessions.projectSession(dir, refresh, since)
    if (!match) return
    const { id, file } = match
    return { id, open: async exact => {
      const result = await sessionOpener({ ...sessionHost, lookup: key => key === id ? file : undefined, exact })(id)
      return result.ok || result.reason === 'terminal-tab' && 'tab'
    } }
  },
  openExternal: url => shell.openExternal(url),
  openPath: dir => shell.openPath(dir),
  changed() {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('monitor:committee-changed')
    remindNew(showCases())
  },
  notify(id, title, body, listed) {
    // 等他接着做的由提醒名单弹，这里再弹就是两次。名单关着时，出错的照旧在这里弹。
    if (listed && !settings.disabled.includes('approval')) return
    if (settings.disabled.includes('error') || monitorForeground()) return
    notice(title, body, committeeFocus + id)
  },
})
/** 立项里等他动手的几条交给菜单栏，和提醒用同一份。 */
function showCases() {
  const waiting = committee.waiting()
  tray?.setCases([...waiting, ...(dailyWaits ? [{ key: dailyFocus, title: '今日分工等你同意' }] : [])])
  return waiting
}
/** 今日分工等不等他同意。和左上角的数用同一个答案。 */
let dailyWaits = false, dailyAsked = 0
async function dailyNeed() {
  dailyAsked = Date.now()
  const need = await dailyPlans.need()
  if (need !== null && dailyWaits !== need) {
    dailyWaits = need
    showCases()
  }
  return need
}
const reminders = new Reminders({
  store: projectStore, now: Date.now, on: () => !settings.disabled.includes('approval'), front: monitorForeground,
  show: ({ title, body, key }) => notice(title, body, key),
})
/** 把现在还等他定的都报一遍。 */
async function remind() {
  if (!reminding || !accepting()) return
  if (reminding.busy) { reminding.again = true; return }
  reminding.busy = true
  try {
    await committee.look()
    await reminders.tick(settings.disabled.includes('claude') ? [] : committee.waiting(), false)
  } catch (error) { console.error('等你确认的事没提醒成', error) }
  const again = reminding?.again
  if (reminding) { delete reminding.busy; delete reminding.again }
  if (again) void remind()
}
let listed = ''
/** 等他定的多了或少了，马上看一遍，不等下一分钟。 */
function remindNew(waiting: readonly { id: string }[]) {
  const ids = waiting.map(({ id }) => id).join('\n')
  if (listed === ids) return
  listed = ids
  void remind()
}
async function parseAttachInput(input: unknown): Promise<GroupAttachInput | null> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  const record = input as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length === 1 && keys[0] === 'path') {
    if (typeof record.path !== 'string' || record.path.length > 4096 || record.path.includes('\0') || !isAbsolute(record.path)) return null
    const info = await stat(record.path).catch(() => null)
    if (!info?.isFile() || info.size > maxGroupFileBytes) return null
    return { path: record.path }
  }
  if (keys.length === 2 && 'name' in record && 'bytes' in record) {
    if (typeof record.name !== 'string' || record.name.length > 4096 || record.name.includes('\0') || !types.isUint8Array(record.bytes) || record.bytes.byteLength > maxGroupFileBytes) return null
    return { name: record.name, bytes: record.bytes }
  }
  return null
}

function busy() {
  return [...new Set([...committee.working(), ...chat.count ? ['快捷回复'] : []])]
}
ipcMain.handle('monitor:dispatch', async (event, ...args: unknown[]) => {
  const [action, id, text, ask] = args
  if (typeof action !== 'string') return null
  const ready = allowed(event) && accepting() && await records.promise && accepting() && allowed(event)
  if (action === 'focus-subscription') return ready && args.length === 2 && typeof id === 'boolean' && recovery?.subscription('monitor:group-focus', id)
  if (typeof action === 'string' && action.startsWith('committee-')) {
    const denied = ['committee-attach', 'committee-handoff', 'committee-set-project-bot'].includes(action) ? 'failed' : action === 'committee-read' || action === 'committee-begin' ? null
      : action === 'committee-check-name' ? 'taken' : false
    if (!ready || settings.disabled.includes('claude')) return denied
    switch (action) {
      case 'committee-read': return args.length === 1 ? committee.read() : null
      case 'committee-attach': {
        const source = args.length === 2 ? await parseAttachInput(id) : null
        return source && accepting() ? committee.attach(source) : 'failed'
      }
      case 'committee-discard': return args.length === 2 && committee.discard(id)
      case 'committee-begin': return args.length === 3 ? committee.begin(id, text) : null
      case 'committee-meet': return args.length === 3 && committee.meet(id, text)
      case 'committee-lookup': return args.length === 3 && committee.lookup(id, text)
      case 'committee-handoff': return args.length === 2 || args.length === 3 ? committee.handoff(id, text) : 'failed'
      case 'committee-told': return args.length === 2 && committee.told(id)
      case 'committee-open-folder': return args.length === 2 && committee.openFolder(id)
      case 'committee-settle': return args.length === 3 && committee.settle(id, text)
      case 'committee-note': return args.length === 3 && committee.note(id, text)
      case 'committee-carry-on': return args.length === 2 && committee.carryOn(id)
      case 'committee-drop': return args.length === 3 && committee.drop(id, args[2])
      case 'committee-pick': return args.length === 4 && committee.pick(id, text, ask)
      case 'committee-set-project-bot': return args.length === 4 ? committee.setProjectBot(id, text, ask) : 'failed'
      case 'committee-set-bot': return args.length === 4 && committee.setBot(id, text, ask)
      case 'committee-revise': return args.length === 3 && committee.revise(id, text)
      case 'committee-shelve': return args.length === 2 && committee.shelve(id)
      case 'committee-check-name': return args.length === 3 ? committee.checkName(id, text) : 'taken'
      case 'committee-approve': return args.length === 5 && committee.approve(id, text, ask, args[4])
      case 'committee-try-first': return args.length === 3 && committee.tryFirst(id, text)
      case 'committee-resume': return args.length === 2 ? committee.resume(id) : args.length === 3 && text === 'back' && committee.back(id)
      default: return null
    }
  }
  // 退出途中也照样存，写了一半的不能丢。
  if (action === 'project-note-save') return allowed(event) && !backup.restoring && args.length === 3 && isNotePlace(id) && (text === null || record(text)) && drafts.save(id, text)
  if (action === 'project-backup-now' || action === 'project-restore') {
    if (!ready) return { state: 'failed' }
    if (action === 'project-backup-now' && args.length === 1) {
      const result = await backup.byHand()
      if (result.state !== 'ok') recordTrouble('后台', '手动备份失败', result.why)
      return result.state === 'ok' ? { state: 'ok' } : { state: 'failed', why: `没备份成：${result.why}。以前的都还在。` }
    }
    if (action !== 'project-restore' || args.length !== 2 || typeof id !== 'string' || id.length > 100) return { state: 'failed' }
    const names = busy()
    if (names.length) return { state: 'blocked', why: names.join('、') + '还有活在干，先去停下再恢复。' }
    checking = true
    const result = await backup.request(id).finally(() => { checking = false })
    if (result.state === 'ok') {
      restarting = true
      setImmediate(() => { app.relaunch(); app.quit() })
    } else {
      recordTrouble('后台', '恢复备份失败', result.why)
    }
    return result
  }
  if (!ready) return null
  if (action === 'project-backups' && args.length === 1) {
    const [list, elsewhere] = await Promise.all([backup.list(), backup.elsewhere()])
    return { ...list, busy: busy(), ...(elsewhere.length && { elsewhere }) }
  }
  if (action === 'project-notes' && args.length === 1) return (await drafts.read()).drafts.filter(({ place }) => isNotePlace(place))
  if (action === 'roles' && args.length === 1) return roles.read()
  if (action === 'set-role' && args.length === 5) return roles.set(id, text, ask, args[4])
  if (action === 'daily-need' && args.length === 1) return dailyNeed()
  if (action === 'daily-read' && args.length === 1) return dailyPlans.read()
  if (action === 'daily-agree' && args.length === 3) return dailyPlans.agree(id, text)
  if (action === 'daily-arrange' && args.length === 3) return dailyPlans.arrange(id, text)
  return null
})

const speech = new GroupSpeech(reportBackgroundTrouble)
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
const sessionHost = { headers: sessions.headers,
  codexCatalog: async () => monitor?.resumeCatalog('codex'),
  processes: () => sampleProcesses(monitor?.discovered ?? new Map()).catch(() => null),
  openExternal: (href: string) => shell.openExternal(href) }
const openSession = sessionOpener({ ...sessionHost, lookup: id => sessions.lookup(id) })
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
const quitTasks = {
  get count() { return chat.count + committee.count + drafts.count },
  async shutdown() {
    leaving = true
    // 还没发出去的中台回复不再发，收尾要等几秒，等不到真的退出。
    autoloop.stop()
    await Promise.all([chat.shutdown(), committee.shutdown().catch(error => console.error('保存立项中断记录失败', error))])
    await drafts.flush()
  },
}
const allowQuit = chatQuit(quitTasks, () => {
  if (restarting) return true
  const names = busy()
  return !names.length || dialog.showMessageBoxSync({
    type: 'question', message: '还有活在做，要退出吗？',
    detail: [committee.working().length > 0 && committee.working().join('、') + '会先停下，下次打开监控台自动接着做。', chat.count > 0 && '快捷回复会停下，已经改的文件留着。'].filter(Boolean).join('\n'),
    buttons: ['停下并退出', '取消'], defaultId: 1, cancelId: 1,
  }) === 0
}, () => app.quit())
ipcMain.handle('monitor:chat-state', (event, ...args: unknown[]) => {
  if (!allowed(event)) return null
  if (args.length > 1) throw new Error('invalid')
  return chat.state(args[0])
})
ipcMain.handle('monitor:chat-send', (event, ...args: unknown[]) => {
  if (!allowed(event) || args.length !== 1) return { ok: false, error: 'invalid' }
  return quitting || checking || restarting ? { ok: false, error: 'quitting' } : chat.send(args[0])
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
  const [harness, assistantExecutable] = await Promise.all([modelSettings.editable(), chatCli.hasAssistantExecutable()])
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
  if (!monitor || !listing || !health || typeof health !== 'object') return false
  if (!tray) return false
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
/** 只读旧项目副本的归属，已移除的副本也要计入历史用量。 */
async function copyOrigins(root: string) {
  const index = await readIndex(root), removed = await readRecord(join(root, 'groups', 'removed.json'))
  const former: CopyOrigin[] = record(removed) && Array.isArray(removed.copies) ? removed.copies : []
  return [...copyOriginsOf(index ?? {}), ...former]
}

/** 归档的会话也算用量，只读数字和工作目录，不进会话清单。 */
function projectUsage() {
  return usage.projects(async current => {
    const [source, copies] = await Promise.all([
      monitor?.usageLogs((['codex', 'claude'] as const).filter(agent => !settings.disabled.includes(agent)), current),
      records.promise.then(ok => ok ? copyOrigins(root) : []),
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

function focusCommittee(item: string) { focusWindow({ channel: 'monitor:group-focus', item }) }

type FocusTarget = { channel: 'monitor:group-focus'; item: string } | { channel: 'monitor:focus'; item: SessionFocus } | { channel: 'monitor:autoloop-focus'; item: number }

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
    else if (pendingFocus.channel === 'monitor:group-focus') win.webContents.send('monitor:group-focus', pendingFocus.item)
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
    void win.loadFile(renderer).catch(error => {
      recordTrouble('界面', '窗口加载失败', error)
      if (attempt === loadAttempt && !loaded) schedule()
    })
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
  win.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame || event.initiator && event.initiator !== win.webContents.mainFrame) event.preventDefault()
  })
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  monitor = createMonitor()
  mainWindow.on('close', event => {
    if (quitting) { speech.dispose(); return }
    // 窗口藏起来或等确认退出时页面还在：让录音照常收尾，不然再打开时一直显示在录音；真关掉时 closed 里再丢弃。
    speech.end()
    if (tray && !settings.disabled.includes('keepInTray')) { event.preventDefault(); mainWindow?.hide() }
    else if (quitTasks.count) { event.preventDefault(); app.quit() }
  })
  mainWindow.on('closed', () => { speech.dispose(); recovery?.dispose(); recovery = undefined; monitor?.close(); monitor = undefined; mainWindow = undefined; floatBar?.close() })
  recovery = watchRenderer(win)
}

function backedUp(result: BackupResult | undefined) {
  if (result?.state === 'failed') recordTrouble('后台', '自动备份失败', result.why)
  else if (result?.broken?.length) recordTrouble('后台', '自动备份有损坏记录', result.broken.join('、'))
  if (result?.tell) notice('Agent 监控台', result.state === 'failed' ? `今天没备份成：${result.why}。以前的都还在。` : `${result.broken!.join('、')}读不出来，别的都备份好了。`)
}
/** 读任何记录以前，先把上次没做完的恢复做完，再做今天的备份；随后各处按先后接着上次的往下走。 */
async function openRecords() {
  const { restore, backup: saved } = await backup.beforeStart()
  if (restore && restore.state !== 'ok') {
    recordTrouble('后台', '恢复备份失败', restore.state, restore.why)
    notice('Agent 监控台', restore.why)
  }
  if (restore?.state === 'stuck') { halted = true; return records.resolve(false) }
  backedUp(saved)
  if (!accepting()) return records.resolve(false)
  readable = true
  records.resolve(true)
  await committee.initialize().catch(error => console.error('读立项记录失败', error))
  if (!accepting()) return
  await committee.look()
  if (!accepting()) return
  showCases()
  reminding = { timer: setInterval(() => { 
    void remind()
    // 窗口开着时它每分钟会问，菜单栏用同一个答案，不再另问一遍。
    if (Date.now() - dailyAsked >= 59_000) void dailyNeed()
  }, 60_000) }
  void remind()
  void dailyNeed()
  backingUp = setInterval(() => void backup.daily().then(backedUp), 3_600_000)
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  const troubleHook = Symbol.for('agent-monitor.trouble-hook')
  type ConsoleHook = Console & { [troubleHook]?: typeof console.error }
  type ProcessHook = NodeJS.Process & { [troubleHook]?: { onUncaught: (error: unknown) => void; close: () => void } }
  const consoleTarget = console as ConsoleHook
  const processTarget = process as ProcessHook
  const previous = processTarget[troubleHook]
  if (previous) {
    previous.close()
    if (typeof process.off === 'function') process.off('uncaughtExceptionMonitor', previous.onUncaught)
    delete processTarget[troubleHook]
  }
  const activeTrouble = new TroubleLog(join(app.getPath('userData'), 'trouble.json'), app.getVersion())
  trouble = activeTrouble
  // 同一进程反复加载主进程时，不重复包裹 console.error，也不叠加未捕获监听。
  const say = consoleTarget[troubleHook] ?? (consoleTarget[troubleHook] = console.error.bind(console))
  console.error = (...parts: unknown[]) => {
    say(...parts)
    try { activeTrouble.add('后台', ...parts) } catch { /* 不影响原报错输出。 */ }
  }
  // 只旁听，不改变出错以后原来的处理。
  const onUncaught = (error: unknown) => { activeTrouble.add('后台', '没接住的错误', error) }
  if (typeof process.on === 'function') {
    processTarget[troubleHook] = { onUncaught, close: () => activeTrouble.close() }
    process.on('uncaughtExceptionMonitor', onUncaught)
  }
  const unexpectedExit = (reason: string) => !quitting && !leaving && reason !== 'clean-exit'
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'window') return
    // 「看效果」里嵌的是他自己项目的网页，那里的报错不算监控台的。
    contents.on('console-message', event => { if (event.level === 'error' && !event.frame?.parent) activeTrouble.add('界面', event.message) })
    contents.on('render-process-gone', (_gone, { reason, exitCode }) => { if (unexpectedExit(reason)) activeTrouble.add('界面', '窗口停了', reason, exitCode) })
    contents.on('unresponsive', () => activeTrouble.add('界面', '窗口卡住了'))
  })
  app.on('child-process-gone', (_event, { type, reason, exitCode }) => { if (unexpectedExit(reason)) activeTrouble.add('后台', '辅助进程停了', type, reason, exitCode) })
  app.on('quit', () => {
    activeTrouble.close()
    if (processTarget[troubleHook]?.onUncaught === onUncaught) {
      if (typeof process.off === 'function') process.off('uncaughtExceptionMonitor', onUncaught)
      delete processTarget[troubleHook]
    }
    if (consoleTarget[troubleHook] === say) {
      console.error = say
      delete consoleTarget[troubleHook]
    }
  })
  app.on('session-created', current => {
    const allowed = (permission: string, main: boolean) => permission === 'clipboard-sanitized-write' && main
    current.setPermissionRequestHandler((_contents, permission, reply, details) => reply(allowed(permission, details.isMainFrame)))
    current.setPermissionCheckHandler((_contents, permission, _origin, details) => allowed(permission, details.isMainFrame))
    current.setDevicePermissionHandler(() => false)
    current.on('will-download', event => event.preventDefault())
  })
  settings.loadCodexHomes()
  app.on('second-instance', showWindow)
  void app.whenReady().then(() => {
    screenLocked = powerMonitor.getSystemIdleState(1) === 'locked'
    powerMonitor.on('lock-screen', () => { screenLocked = true; sendVisible(); sendForeground(false); floatBar?.sleep() })
    powerMonitor.on('unlock-screen', () => { screenLocked = false; sendForeground(true); sendVisible(); floatBar?.wake(); void remind() })
    powerMonitor.on('suspend', () => { suspended = true; sendVisible(); sendForeground(false); floatBar?.sleep() })
    powerMonitor.on('resume', () => {
      suspended = false; sendForeground(true); sendVisible(); floatBar?.wake()
      void remind()
      if (backingUp) void backup.daily().then(backedUp)
    })
    session.defaultSession.webRequest.onBeforeRequest((details, callback) =>
      callback({ cancel: /^(?:https?|wss?):/iu.test(details.url) && !explainer.allowsRequest(details) }))
    let launchHidden = false
    try {
      tray = new MonitorTray(join(__dirname, 'tray-icon.png'), showWindow, item => focusWindow({ channel: 'monitor:focus', item }), () => app.quit(),
        item => focusWindow({ channel: 'monitor:autoloop-focus', item }), openSession, monitorForeground, focusCommittee)
      try { launchHidden = !!app.getLoginItemSettings().wasOpenedAtLogin } catch { launchHidden = false }
    } catch (error) {
      recordTrouble('后台', '托盘创建失败', error)
      /* no tray: window close remains a normal quit */
    }
    tray?.applySettings(settings.disabled, settings.options)
    // 叫回浮标、看等着处理的事都靠菜单栏，没有它就不开浮标。
    if (tray && floatSupported(homedir())) try {
      floatBar = new FloatBar({
        home: homedir(), place: join(root, 'float.json'), savePlace: at => writeSettings(join(root, 'float.json'), at), awake: () => !screenLocked && !suspended,
        wanted: () => settings.float && !quitting,
        openWaiting: window => tray?.openWaiting(window), openMonitor: showWindow,
        hide: () => toggleFloat(false), failed: dropFloat, trouble: reportBackgroundTrouble,
      })
      const bar = floatBar
      tray.attachFloat({ shown: () => bar.shown, toggle: toggleFloat, waiting: count => bar.setWaiting(count) })
      if (settings.float) showFloat(true)
    } catch (error) { dropFloat(error) }
    else if (!tray) settings.dropFloat()
    autoloop.start()
    openWindow(!launchHidden)
    void openRecords().catch(error => {
      halted = true
      records.resolve(false)
      console.error('打开立项记录失败', error)
    })
    void settings.refreshCodexHomes(() => !quitting)
    app.on('activate', () => { if (!mainWindow) { openWindow(); if (settings.float) showFloat(true) } else showWindow() })
  })
  let stoppingModels: Promise<void> | undefined
  app.on('before-quit', event => {
    // 等草稿存完会再退一次，收尾只做一遍。
    if (!allowQuit(event) || quitting) return
    quitting = true
    stoppingModels = Promise.all([roles.cancel(), dailyPlans.cancel()]).then(() => {}).finally(() => { stoppingModels = undefined })
    clearInterval(reminding?.timer); clearInterval(backingUp)
    reminding = undefined
    if (readable) void committee.shutdown().catch(() => {})
    floatBar?.close()
    speech.dispose()
    recovery?.dispose()
    monitor?.close()
    codexBar.dispose()
    autoloop.stop(); tray?.dispose(); void usage.close()
    activeTrouble.close()
  })
  // 关窗时页面会把他刚写的字再存一次，等存完再真的退。
  app.on('will-quit', event => {
    if (!drafts.count && !stoppingModels) return
    event.preventDefault()
    void Promise.all([stoppingModels, drafts.flush().catch(error => console.error('保存草稿失败', error))]).then(() => app.quit())
  })
  app.on('window-all-closed', () => app.quit())
}
