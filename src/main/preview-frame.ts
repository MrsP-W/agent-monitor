import { localHostname } from './explain-sensitive.ts'
import { installPreviewPage } from './preview-page.ts'

type Running = (origin: string, localPort?: number) => boolean
type Request = Pick<Electron.OnBeforeRequestListenerDetails, 'frame' | 'resourceType' | 'url' | 'initiatorOrigin'>

export function previewRequest(details: Request, main: Electron.WebFrameMain | undefined, renderer: string, running: Running) {
  const { frame, resourceType, initiatorOrigin } = details
  if (!main || main.url !== renderer || !frame || frame.parent !== main || resourceType === 'mainFrame') return false
  const url = URL.parse(details.url)
  if (!url) return false
  const origin = URL.parse(frame.url)?.origin
  if (resourceType === 'subFrame') {
    // 第一跳时子框架还没有提交文档，后续导航必须留在原来的预览。
    const initial = !frame.url || frame.url === 'about:blank'
    return url.protocol === 'http:' && running(url.origin) && (initial || url.origin === origin) &&
      (!initiatorOrigin || initiatorOrigin === 'file://' || initiatorOrigin === url.origin)
  }
  if (!origin || (initiatorOrigin && initiatorOrigin !== origin)) return false
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return false
  // 每一跳都重新核对目标，不能沿用跳转前公网地址的放行结果。
  const port = Number(url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80))
  return running(origin, localHostname(url.hostname) ? port : undefined)
}

export function previewHeaders(headers: Record<string, string[]>) {
  const result: Record<string, string[]> = {}
  for (const [name, values] of Object.entries(headers)) {
    if (/^x-frame-options$/iu.test(name)) continue
    if (!/^content-security-policy(?:-report-only)?$/iu.test(name)) { result[name] = values; continue }
    const kept = values.map(value => value.split(',').map(policy => policy.split(';')
      .filter(rule => !/^\s*frame-ancestors(?:\s|$)/iu.test(rule)).join(';')).join(',')).filter(value => value.trim())
    if (kept.length) result[name] = kept
  }
  return result
}

export function secureSession(session: Electron.Session, allows: (details: Request) => boolean) {
  // 只留监控台自己的「复制」；嵌进来的网页什么权限都不给。
  const allowed = (permission: string, isMainFrame: boolean) => permission === 'clipboard-sanitized-write' && isMainFrame
  session.setPermissionRequestHandler((_contents, permission, reply, details) => reply(allowed(permission, details.isMainFrame)))
  session.setPermissionCheckHandler((_contents, permission, _origin, details) => allowed(permission, details.isMainFrame))
  session.setDevicePermissionHandler(() => false)
  session.on('will-download', event => event.preventDefault())
  session.webRequest.onHeadersReceived((details, reply) => {
    if (details.resourceType !== 'subFrame' || !allows(details)) { reply({}); return }
    const responseHeaders = previewHeaders(details.responseHeaders ?? {})
    const csp = Object.keys(responseHeaders).find(key => key.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy'
    // 与网页自己的策略一起生效，禁止跳出面板、开窗和下载。
    ;(responseHeaders[csp] ??= []).push('sandbox allow-scripts allow-same-origin allow-forms allow-modals')
    reply({ responseHeaders })
  })
}

export function previewFrames(contents: Electron.WebContents, renderer: string, running: Running,
  lookup: (processId: number, routingId: number) => Electron.WebFrameMain | undefined | null) {
  contents.on('will-frame-navigate', event => {
    if (event.isMainFrame) {
      if (event.initiator && event.initiator !== contents.mainFrame) event.preventDefault()
      return
    }
    if (!previewRequest({ frame: event.frame, resourceType: 'subFrame', url: event.url }, contents.mainFrame, renderer, running)) event.preventDefault()
  })
  contents.on('did-frame-finish-load', (_event, main, processId, routingId) => {
    if (main) return
    const frame = lookup(processId, routingId)
    if (!frame || !previewRequest({ frame, resourceType: 'subFrame', url: frame.url }, contents.mainFrame, renderer, running)) return
    void frame.executeJavaScript('(' + installPreviewPage.toString() + ')()').catch(() => {})
  })
}
