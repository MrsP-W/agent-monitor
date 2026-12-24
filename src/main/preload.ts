import { contextBridge, ipcRenderer } from 'electron'
import { createMonitorBridge } from './monitor-preload.ts'
if (window.top === window.self) installMonitor()

function installMonitor() {
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.dataset.platform = process.platform
    if (process.env.HOME) document.documentElement.dataset.home = process.env.HOME
    updatePresentation()
    updateVisible()
  })
  let foreground = false
  let visible = false
  function updatePresentation() {
    const active = String(foreground && !document.hidden)
    if (document.documentElement.dataset.foreground === active) return
    document.documentElement.dataset.foreground = active
    window.dispatchEvent(new Event('monitor-foreground'))
  }
  ipcRenderer.on('monitor:foreground', (_event, value: boolean) => {
    foreground = value
    if (document.documentElement) updatePresentation()
  })
  function updateVisible() {
    document.documentElement.dataset.visible = String(visible && !document.hidden)
    window.dispatchEvent(new Event('monitor-visible'))
  }
  ipcRenderer.on('monitor:visible', (_event, value: boolean) => {
    visible = value
    if (document.documentElement) updateVisible()
  })
  document.addEventListener('visibilitychange', () => { updateVisible(); updatePresentation() })
  ipcRenderer.on('monitor:fullscreen', (_event, fullscreen: boolean) => {
    if (fullscreen) document.documentElement.dataset.fullscreen = 'true'
    else delete document.documentElement.dataset.fullscreen
  })
  contextBridge.exposeInMainWorld('dshDesktop', {
    installations: () => ipcRenderer.invoke('monitor:installations'),
    openExternal: (href: string) => ipcRenderer.invoke('monitor:open-external', href),
    modelSettings: {
      read: () => ipcRenderer.invoke('monitor:model-read'),
      save: (request: unknown) => ipcRenderer.invoke('monitor:model-save', request),
      key: (request: unknown) => ipcRenderer.invoke('monitor:model-key', request),
    },
    generationMonitor: createMonitorBridge({
      generationAttention: 'monitor:attention', generationFocus: 'monitor:focus',
      generationSettings: 'monitor:settings', openSession: 'monitor:open-session', explain: 'monitor:explain', explainKey: 'monitor:explain-key',
      chat: { state: 'monitor:chat-state', send: 'monitor:chat-send', changed: 'monitor:chat-changed' },
      autoloop: { state: 'monitor:autoloop', answer: 'monitor:autoloop-answer', changed: 'monitor:autoloop-changed', focus: 'monitor:autoloop-focus' },
      dispatch: 'monitor:dispatch',
      committeeChanged: 'monitor:committee-changed',
      groupChanged: 'monitor:group-changed',
      projectChanged: 'monitor:project-changed',
      voice: { listen: 'monitor:listen', hearing: 'monitor:hearing' },
      generationFiles: 'monitor:files', generationRead: 'monitor:read', generationUsage: 'monitor:usage',
      generationUsageAlerts: 'monitor:usage-alerts', generationProcesses: 'monitor:processes', generationChanged: 'monitor:changed',
    }, async () => null),
  })
}
