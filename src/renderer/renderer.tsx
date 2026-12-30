import { useEffect, useSyncExternalStore } from 'react'
import { MarkdownDelegateProvider } from './primitives/markdown/MarkdownDelegate.tsx'
import { createRoot } from 'react-dom/client'
import './theme/base.css'
import './theme/motion.css'
import './theme/design-platform.css'
import './theme/focus.css'
import './theme/shiki.css'
import './theme/workbench-hud.css'
import './web/base.css'
import { ICON_SYMBOLS } from './primitives/index.ts'
import { ModelSettings, type ModelSettingsBridge } from './workbench/ModelSettings.tsx'
import { WorkbenchShell, useLocalInstallations, type WorkbenchShellProps, type WorkbenchText } from './workbench/WorkbenchShell.tsx'
import { EMPTY_MONITOR, type MonitorSnapshot } from './workbench/monitor/model.ts'
import { startMonitor, zh } from './workbench/start-monitor.ts'
import type { WorkbenchView } from './workbench/activity.ts'
import './standalone.css'

const sprite = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
sprite.setAttribute('aria-hidden', 'true')
sprite.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden'
for (const [id, markup] of Object.entries(ICON_SYMBOLS)) {
  const root = new DOMParser().parseFromString(markup, 'image/svg+xml').documentElement
  const symbol = document.createElementNS('http://www.w3.org/2000/svg', 'symbol')
  for (const { name, value } of root.attributes) if (!['width', 'height', 'xmlns', 'class', 'aria-hidden'].includes(name)) symbol.setAttribute(name, value)
  symbol.id = id
  symbol.append(...Array.from(root.childNodes).map(node => document.importNode(node, true)))
  sprite.append(symbol)
}
document.body.prepend(sprite)
const activity: WorkbenchView = { steps: [], trace: [], files: [], file: null, sending: false, failed: false }
const t: WorkbenchText = (key, params) => zh[key].replace(/\{(\w+)\}/g, (match, name: string) => params && name in params ? String(params[name]) : match)
const SessionProvider: WorkbenchShellProps['SessionProvider'] = ({ children }) => <>{children}</>
declare global {
  interface Window {
    dshDesktop: {
      openExternal(href: string): Promise<boolean>
      installations: import('../main/ipc.ts').MonitorProductApi['installations']
      modelSettings: ModelSettingsBridge
      generationMonitor: {
        explain: NonNullable<WorkbenchShellProps['explain']>
        reportUsageAlerts: NonNullable<WorkbenchShellProps['reportUsageAlerts']>
        projectUsage: NonNullable<WorkbenchShellProps['projectUsage']>
        dispatch?: WorkbenchShellProps['dispatch']
        openSession: import('../shared/native-decision.ts').OpenSession
        chat?: import('../shared/chat.ts').ChatBridge
        settings: NonNullable<WorkbenchShellProps['settingsBridge']>
        autoloop?: NonNullable<WorkbenchShellProps['autoloopBridge']>
      }
    }
  }
}
const renderModelSettings = () => <ModelSettings t={t} bridge={window.dshDesktop.modelSettings} />
const renderSlot: WorkbenchShellProps['renderSlot'] = () => null
const changes = new EventTarget()
let latest = EMPTY_MONITOR
function subscribe(change: () => void) {
  changes.addEventListener('change', change)
  return () => changes.removeEventListener('change', change)
}
const useMonitor: NonNullable<WorkbenchShellProps['useMonitor']> = select =>
  useSyncExternalStore(subscribe, () => select(latest))

function App() {
  const { installations, refreshInstallations } = useLocalInstallations(window.dshDesktop.installations)
  useEffect(() => startMonitor((snapshot: MonitorSnapshot) => {
    latest = snapshot
    changes.dispatchEvent(new Event('change'))
  }), [])
  return <MarkdownDelegateProvider openExternalLink={window.dshDesktop.openExternal}><WorkbenchShell installations={installations} onEnterSettings={refreshInstallations} t={t} useActivity={select => select(activity)} useMonitor={useMonitor}
    reportUsageAlerts={window.dshDesktop.generationMonitor.reportUsageAlerts}
    projectUsage={window.dshDesktop.generationMonitor.projectUsage}
    dispatch={window.dshDesktop.generationMonitor.dispatch}
    openSession={window.dshDesktop.generationMonitor.openSession} explain={window.dshDesktop.generationMonitor.explain} settingsBridge={window.dshDesktop.generationMonitor.settings} autoloopBridge={window.dshDesktop.generationMonitor.autoloop} chatBridge={window.dshDesktop.generationMonitor.chat} renderModelSettings={installations?.harness ? renderModelSettings : undefined}
    sessionOf={() => undefined} SessionProvider={SessionProvider} renderSlot={renderSlot} /></MarkdownDelegateProvider>
}
createRoot(document.getElementById('root')!).render(<App />)
