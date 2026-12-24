import { addFailedSession, attentionSources, type DiscoveryHealth, limitFailedSessions, type FailedSessions } from '../shared/native-decision.ts'
import { hashContent } from '../shared/chat-decision.ts'
import { revokedCodexSession } from '../shared/codex-records.ts'
import { maxGroupFileBytes, type GroupAttach } from '../shared/dispatch.ts'
import { projectActions, type ProjectBridge } from '../shared/project.ts'
import { maxStreams } from '../shared/log-slice.ts'
import { ipcRenderer, webUtils } from 'electron'
import type { AddExplainProjectResult, LocalMonitorSettings, MonitorProductApi } from './ipc.ts'
import { createListingDecoder, type ListingReply } from './listing-delta.ts'

type Bridge = NonNullable<MonitorProductApi['generationMonitor']>
type Channels = Record<'generationAttention' | 'generationFocus' | 'generationFiles'
  | 'generationRead' | 'generationUsage' | 'generationUsageAlerts' | 'generationProcesses' | 'generationChanged' | 'explain' | 'explainKey', string> & {
  openSession?: string
  generationSettings?: string
  chat?: { state: string; send: string; changed: string }
  autoloop?: { state: string; answer: string; changed: string; focus: string }
  dispatch?: string
  voice: { listen: string; hearing: string }
  committeeChanged: string
  groupChanged: string
  projectChanged: string
}

/**
 * @param channels - IPC names registered by this host.
 * @param readText - Host-specific selected-file reader.
 * @returns Monitor methods scoped to this renderer's IPC connection.
 */
export function createMonitorBridge(channels: Channels, readText: Bridge['readText']): Bridge {
  let streamIds: string[] = []
  let fileSession: string | undefined
  const approvals = new Map<string, string[]>()
  window.addEventListener('dsh:monitor-file-selected', event => {
    fileSession = (event as CustomEvent<{ sessionId: string } | undefined>).detail?.sessionId
  })
  window.addEventListener('dsh:monitor-streams', event => {
    const ids: unknown = (event as CustomEvent).detail
    streamIds = Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string').slice(0, maxStreams) : []
  })
  let lastUsage: { signature: string; recheckAt: number; result: Promise<boolean> } | undefined
  let accepted: string | undefined
  let revision = 0
  let catalog = new Set<string>()
  let directoryStatus: string | undefined
  const listings = createListingDecoder<DiscoveryHealth>()
  let listedHealth: DiscoveryHealth | null = null
  function invalidateReport() {
    accepted = undefined
    revision++
  }
  function settingsChanged(updated: LocalMonitorSettings) {
    lastUsage = undefined
    return updated
  }
  const settings = channels.generationSettings
  const openSession = channels.openSession
  const chat = channels.chat
  const autoloop = channels.autoloop
  const { dispatch, voice, committeeChanged, groupChanged, projectChanged } = channels
  async function attach(file: File, send: (input: unknown) => Promise<GroupAttach>) {
    if (!file || typeof file !== 'object' || typeof file.name !== 'string' || typeof file.size !== 'number' || typeof file.arrayBuffer !== 'function' || !Number.isFinite(file.size) || file.size < 0) return 'failed' as const
    if (file.size > maxGroupFileBytes) return 'too-big' as const
    let path = ''
    try { path = webUtils.getPathForFile(file) } catch { path = '' }
    if (path) return send({ path })
    let bytes: Uint8Array
    try { bytes = new Uint8Array(await file.arrayBuffer()) } catch { return 'failed' as const }
    if (bytes.byteLength > maxGroupFileBytes) return 'too-big' as const
    return send({ name: file.name, bytes })
  }
  function subscribeFocus<T>(channel: string, request: string, listener: (item: T) => void) {
    const handle = (_event: Electron.IpcRendererEvent, item: T) => listener(item)
    ipcRenderer.on(channel, handle)
    void ipcRenderer.invoke(request, 'focus-subscription', true)
    return () => {
      ipcRenderer.off(channel, handle)
      if (!ipcRenderer.listenerCount(channel)) void ipcRenderer.invoke(request, 'focus-subscription', false)
    }
  }
  return {
    async explain(request) {
      const result: Awaited<ReturnType<Bridge['explain']>> = await ipcRenderer.invoke(channels.explain, request)
      if (!result.ok || !result.cached) window.dispatchEvent(new Event('monitor-settings-changed'))
      return result
    },
    ...(openSession && { openSession: (id, decision) => ipcRenderer.invoke(openSession, id, decision) }),
    ...(chat && { chat: {
      state: id => ipcRenderer.invoke(chat.state, id),
      send: request => ipcRenderer.invoke(chat.send, request),
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, task: Parameters<typeof listener>[0]) => listener(task)
        ipcRenderer.on(chat.changed, handle)
        return () => { ipcRenderer.off(chat.changed, handle) }
      },
    } }),
    ...(autoloop && { autoloop: {
      get: refresh => ipcRenderer.invoke(autoloop.state, refresh),
      answer: (id, choice, text, serviceId, version, digest) => ipcRenderer.invoke(autoloop.answer, id, choice, text, serviceId, version, digest),
      subscribe(listener) {
        const handle = (_event: Electron.IpcRendererEvent, snapshot: Parameters<typeof listener>[0]) => listener(snapshot)
        ipcRenderer.on(autoloop.changed, handle)
        return () => { ipcRenderer.off(autoloop.changed, handle) }
      },
      onFocus: listener => subscribeFocus(autoloop.focus, autoloop.state, listener),
    } }),
    ...(dispatch && { dispatch: {
      committee: {
        read: () => ipcRenderer.invoke(dispatch, 'committee-read'),
        onChange(listener) {
          const handle = () => listener()
          ipcRenderer.on(committeeChanged, handle)
          return () => { ipcRenderer.off(committeeChanged, handle) }
        },
        attach: file => attach(file, input => ipcRenderer.invoke(dispatch, 'committee-attach', input)),
        discard: file => ipcRenderer.invoke(dispatch, 'committee-discard', file),
        begin: (text, files) => ipcRenderer.invoke(dispatch, 'committee-begin', text, files),
        meet: (id, answers) => ipcRenderer.invoke(dispatch, 'committee-meet', id, answers),
        settle: (id, how) => ipcRenderer.invoke(dispatch, 'committee-settle', id, how),
        carryOn: id => ipcRenderer.invoke(dispatch, 'committee-carry-on', id),
        drop: id => ipcRenderer.invoke(dispatch, 'committee-drop', id),
        pick: (id, dispute, option) => ipcRenderer.invoke(dispatch, 'committee-pick', id, dispute, option),
        setProjectBot: (id, kind, choice) => ipcRenderer.invoke(dispatch, 'committee-set-project-bot', id, kind, choice),
        setBot: (id, kind, change) => ipcRenderer.invoke(dispatch, 'committee-set-bot', id, kind, change),
        revise: (id, text) => ipcRenderer.invoke(dispatch, 'committee-revise', id, text),
        shelve: id => ipcRenderer.invoke(dispatch, 'committee-shelve', id),
        checkName: (name, id) => ipcRenderer.invoke(dispatch, 'committee-check-name', name, id),
        approve: (id, name, home) => ipcRenderer.invoke(dispatch, 'committee-approve', id, name, home),
        back: id => ipcRenderer.invoke(dispatch, 'committee-resume', id, 'back'),
        resume: id => ipcRenderer.invoke(dispatch, 'committee-resume', id),
      },
      previews: {
        read: key => ipcRenderer.invoke(dispatch, 'preview-read', key),
        start: key => ipcRenderer.invoke(dispatch, 'preview-start', key),
        stop: key => ipcRenderer.invoke(dispatch, 'preview-stop', key),
        openFile: (key, index) => ipcRenderer.invoke(dispatch, 'preview-file', key, index),
        capture: (key, rect) => ipcRenderer.invoke(dispatch, 'preview-capture', key, rect),
        onChange(listener) {
          const handle = (_event: Electron.IpcRendererEvent, _revoked: unknown, key?: string) => {
            if (typeof key === 'string') listener(key)
          }
          ipcRenderer.on(channels.generationChanged, handle)
          return () => { ipcRenderer.off(channels.generationChanged, handle) }
        },
      },
      project: {
        // 参数和返回照 ProjectBridge 原样过，方法和动作的对应只写在 projectActions 一处。
        ...Object.fromEntries(Object.entries(projectActions).map(([method, action]) => [method, (...args: unknown[]) => ipcRenderer.invoke(dispatch, action, ...args)])) as unknown as Omit<ProjectBridge, 'onChange'>,
        onChange(listener) {
          const handle = () => listener()
          ipcRenderer.on(projectChanged, handle)
          return () => { ipcRenderer.off(projectChanged, handle) }
        },
      },
      groups: () => ipcRenderer.invoke(dispatch, 'groups'),
      onGroupChanged(listener) {
        const handle = (_event: Electron.IpcRendererEvent, key: string) => listener(key)
        ipcRenderer.on(groupChanged, handle)
        return () => { ipcRenderer.off(groupChanged, handle) }
      },
      board: () => ipcRenderer.invoke(dispatch, 'board'),
      decisions: () => ipcRenderer.invoke(dispatch, 'decisions'),
      recap: day => day === undefined ? ipcRenderer.invoke(dispatch, 'recap') : ipcRenderer.invoke(dispatch, 'recap', day),
      effect: days => ipcRenderer.invoke(dispatch, 'effect', days),
      judge: (key, task, criterion, verdict) => ipcRenderer.invoke(dispatch, 'judge', key, task, criterion, verdict),
      chat: (key, upto) => upto === undefined ? ipcRenderer.invoke(dispatch, 'chat', key) : ipcRenderer.invoke(dispatch, 'chat', key, upto),
      say: (key, text, ask, files, look, named, task, id) => id !== undefined ? ipcRenderer.invoke(dispatch, 'say', key, text, ask, files, look, named, task, id) : task !== undefined ? ipcRenderer.invoke(dispatch, 'say', key, text, ask, files, look, named, task) : named === undefined ? ipcRenderer.invoke(dispatch, 'say', key, text, ask, files, look) : ipcRenderer.invoke(dispatch, 'say', key, text, ask, files, look, named),
      attach: (key, file) => attach(file, input => ipcRenderer.invoke(dispatch, 'attach', key, input)),
      preview: id => ipcRenderer.invoke(dispatch, 'preview', id),
      openResult: (key, message, index) => ipcRenderer.invoke(dispatch, 'open-result', key, message, index),
      openFile: id => ipcRenderer.invoke(dispatch, 'open-file', id),
      discard: (key, id) => ipcRenderer.invoke(dispatch, 'discard', key, id),
      listen: () => ipcRenderer.invoke(voice.listen, 'start'),
      stopListening: () => ipcRenderer.invoke(voice.listen, 'stop'),
      onHearing(listener) {
        const handle = (_event: Electron.IpcRendererEvent, text: string, done?: boolean) => listener(text, done === true)
        ipcRenderer.on(voice.hearing, handle)
        return () => { ipcRenderer.off(voice.hearing, handle) }
      },
      halt: key => ipcRenderer.invoke(dispatch, 'halt', key),
      compact: key => ipcRenderer.invoke(dispatch, 'compact', key),
      rules: key => ipcRenderer.invoke(dispatch, 'rules', key),
      saveRule: (key, draft, id) => ipcRenderer.invoke(dispatch, 'save-rule', key, draft, id),
      pauseRule: (key, id, paused) => ipcRenderer.invoke(dispatch, 'pause-rule', key, id, paused),
      removeRule: (key, id) => ipcRenderer.invoke(dispatch, 'remove-rule', key, id),
      runRule: (key, id) => ipcRenderer.invoke(dispatch, 'run-rule', key, id),
      openThing: (key, text, files, look, named, id) => id !== undefined ? ipcRenderer.invoke(dispatch, 'open-thing', key, text, files, look, named, id) : named === undefined ? ipcRenderer.invoke(dispatch, 'open-thing', key, text, files, look) : ipcRenderer.invoke(dispatch, 'open-thing', key, text, files, look, named),
      mergeThing: (key, stamp, text, secrets, agreed) => agreed === undefined ? ipcRenderer.invoke(dispatch, 'merge-thing', key, stamp, text, secrets) : ipcRenderer.invoke(dispatch, 'merge-thing', key, stamp, text, secrets, agreed),
      dropThing: (key, agreed) => agreed === undefined ? ipcRenderer.invoke(dispatch, 'drop-thing', key) : ipcRenderer.invoke(dispatch, 'drop-thing', key, agreed),
      changes: key => ipcRenderer.invoke(dispatch, 'changes', key),
      changeText: (key, place, path, commit) => ipcRenderer.invoke(dispatch, 'change-text', key, place, path, commit),
      commitChanges: (key, place, paths, stamp, text) => ipcRenderer.invoke(dispatch, 'commit-changes', key, place, paths, stamp, text),
      detail: id => ipcRenderer.invoke(dispatch, 'detail', id),
      roles: () => ipcRenderer.invoke(dispatch, 'roles'),
      setRole: (id, choice) => ipcRenderer.invoke(dispatch, 'set-role', id, choice?.model, choice?.effort, choice?.context),
      stop: id => ipcRenderer.invoke(dispatch, 'stop', id),
    } }),
    ...(settings && { settings: {
      get: () => ipcRenderer.invoke(settings),
      explainKey: (...args) => ipcRenderer.invoke(channels.explainKey, ...args),
      setExplain: enabled => ipcRenderer.invoke(settings, 'setExplain', enabled).then(settingsChanged),
      async addExplainProject(cwd) {
        const result: AddExplainProjectResult = await ipcRenderer.invoke(settings, 'addExplainProject', cwd)
        return 'reason' in result ? result : settingsChanged(result)
      },
      removeExplainProject: cwd => ipcRenderer.invoke(settings, 'removeExplainProject', cwd).then(settingsChanged),
      addExplainWord: word => ipcRenderer.invoke(settings, 'addExplainWord', word).then(settingsChanged),
      removeExplainWord: word => ipcRenderer.invoke(settings, 'removeExplainWord', word).then(settingsChanged),
      addCodexHome: () => ipcRenderer.invoke(settings, 'addCodexHome').then(settingsChanged),
      removeCodexHome: path => ipcRenderer.invoke(settings, 'removeCodexHome', path).then(settingsChanged),
      set: (key, enabled) => ipcRenderer.invoke(settings, key, enabled).then(settingsChanged),
      setOption: (name, enabled) => ipcRenderer.invoke(settings, 'setOption', name, enabled).then(settingsChanged),
    } }),
    reportUsageAlerts(items) {
      const signature = JSON.stringify(items)
      if (lastUsage?.signature === signature && Date.now() < lastUsage.recheckAt) return lastUsage.result
      const result: Promise<boolean> = ipcRenderer.invoke(channels.generationUsageAlerts, items).then(reply => {
        if (typeof reply !== 'number') return reply === true
        if (lastUsage?.result === result) lastUsage.recheckAt = reply
        return true
      }, () => false)
      lastUsage = { signature, result, recheckAt: Infinity }
      void result.then(ok => { if (!ok && lastUsage?.result === result) lastUsage = undefined })
      return result
    },
    async reportAttention(items, health, failedSessionIds, pendingQuestionSessionIds = [], completions = [], dismissed = []) {
      const groups: FailedSessions = { codex: [], antigravity: [], claude: [] }
      for (const id of failedSessionIds) addFailedSession(groups, id)
      limitFailedSessions(groups)
      for (const source of attentionSources) {
        const group = groups[source]
        if (group !== 'overflow') group.sort()
      }
      const issues = items.map(item => JSON.stringify([item.sessionId, item.issueId, item.stepId, item.source, item.kind, item.project, item.nativeKind, item.question, item.summary, item.recordContent, item.at, item.timeRecorded])).sort()
      const pending = [...pendingQuestionSessionIds].sort()
      const done = completions.map(item => JSON.stringify([item.sessionId, item.source, item.project, item.at])).sort()
      const signature = JSON.stringify([issues, health.codex, health.claude, health.antigravity, groups, pending, done, dismissed])
      if (accepted === signature) return true
      accepted = undefined
      const attempt = ++revision
      const reports = await Promise.all(items.map(async item => {
        const { recordContent, ...report } = item
        return recordContent === undefined ? report : { ...report, contentDigest: await hashContent(recordContent) }
      }))
      if (revision !== attempt) return false
      const ok = await ipcRenderer.invoke(channels.generationAttention, reports, health, groups, pending, completions, dismissed) === true
      if (!ok || revision !== attempt) return ok
      for (const source of attentionSources) {
        const group = groups[source]
        if (health[source] !== 'ok' || group === 'overflow') continue
        const failed = new Set(group)
        const keep = approvals.get(source)?.filter(id => failed.has(id)) ?? []
        const current = items.filter(item => item.source === source && item.kind === 'approval' && !failed.has(item.sessionId))
        approvals.set(source, [...keep, ...current.map(item => item.sessionId)])
      }
      accepted = signature
      return true
    },
    onAttentionFocus: listener => subscribeFocus(channels.generationFocus, channels.generationAttention, listener),
    health: async () => listedHealth,
    files: async () => {
      const active = new Set([...streamIds, ...Array.from(approvals.values()).flat()])
      if (fileSession) active.add(fileSession)
      const request = (known: number | undefined): Promise<ListingReply<DiscoveryHealth>> =>
        ipcRenderer.invoke(channels.generationFiles, [...active], document.documentElement.dataset.foreground === 'false', known)
      let listing = listings.apply(await request(listings.revision))
      // 断档时要一次整份；整份不带基准版本，一定能应用。
      if (listing === 'resync') listing = listings.apply(await request(undefined))
      if (listing === 'resync') throw new Error('清单无法同步')
      const { files, health } = listing
      const status = health ? attentionSources.map(source => health[source]).join(',') : undefined
      const ids = new Set(files.map(file => JSON.stringify([file.product, file.path, file.identity, file.cursorRevision])))
      if (status !== directoryStatus || ids.size !== catalog.size || [...ids].some(id => !catalog.has(id))) invalidateReport()
      directoryStatus = status
      catalog = ids
      listedHealth = health
      return files
    },
    usage: () => ipcRenderer.invoke(channels.generationUsage),
    projectUsage: () => ipcRenderer.invoke(channels.generationUsage, 'projects'),
    processes: () => ipcRenderer.invoke(channels.generationProcesses),
    read: (path, offset, max) => ipcRenderer.invoke(channels.generationRead, path, offset, max),
    readText,
    subscribe(listener) {
      const handle = (_event: Electron.IpcRendererEvent, revoked?: readonly string[], previewKey?: string) => {
        if (previewKey !== undefined) return
        if (revoked) {
          approvals.set('codex', (approvals.get('codex') ?? []).filter(id => !revokedCodexSession(id, revoked)))
          invalidateReport()
          window.dispatchEvent(new Event('monitor-settings-changed'))
        }
        listener(revoked)
      }
      ipcRenderer.on(channels.generationChanged, handle)
      return () => { ipcRenderer.off(channels.generationChanged, handle) }
    },
  }
}
