import type { PreviewAsk, PreviewSpot, PreviewTell } from '../shared/preview.ts'

/** 整个函数以源码注入子框架，不能引用主进程里的变量。 */
export function installPreviewPage() {
  const installed = Symbol.for('agent-monitor.preview')
  const tell = (message: PreviewTell) => parent.postMessage(message, '*')
  if (Reflect.has(document, installed)) return
  Reflect.set(document, installed, true)
  let picking = false, pending = false
  let tracked: Extract<PreviewAsk, { type: 'track' }>['spots'] = []
  const page = () => location.pathname + location.search + location.hash
  const short = (value: string) => {
    const text = value.replace(/\s+/gu, ' ').trim()
    return text.length > 36 ? text.slice(0, 36) + '…' : text
  }
  function describe(node: Element) {
    const kind = node.matches('button,[role=button],input[type=submit],input[type=button]') ? '按钮'
      : node.matches('input[type=password]') ? '密码框' : node.matches('input[type=checkbox]') ? '复选框'
      : node.matches('input,textarea') ? '输入框' : node.matches('select') ? '下拉框'
      : node.matches('a') ? '链接' : node.matches('img') ? '图片' : ''
    const visible = node instanceof HTMLElement && !node.matches('input,textarea,select,[contenteditable]')
      ? node.innerText ?? node.textContent : ''
    const label = short(visible || '') || short(node.getAttribute('aria-label') || '') ||
      short(node.getAttribute('alt') || node.querySelector('img')?.alt || '')
    return label ? '「' + label + '」' + kind : kind || '页面区域'
  }
  function pathOf(element: Element) {
    const parts: string[] = []
    for (let node: Element | null = element; node; node = node.parentElement) {
      const tag = node.localName
      for (const attr of ['id', 'data-testid', 'data-test', 'data-qa', 'name', 'aria-label', 'alt']) {
        const value = node.getAttribute(attr)
        if (!value || /[\r\n\f]/u.test(value)) continue
        const selector = '[' + attr + '=' + JSON.stringify(value) + ']'
        if (document.querySelectorAll(selector).length === 1) return [selector, ...parts].join(' > ')
      }
      const siblings = node.parentElement ? [...node.parentElement.children].filter(item => item.localName === tag) : []
      parts.unshift(siblings.length > 1 ? tag + ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : tag)
    }
    return parts.join(' > ')
  }
  function find(spot: PreviewSpot) {
    try { return spot.page === page() ? document.querySelector(spot.path) : null } catch { return null }
  }
  // 整页跳转会换掉当前脚本，只把这一次滚动的目标带到同源新页面。
  const slot = 'agent-monitor.preview.scroll'
  let wanted: PreviewSpot | undefined
  try {
    const saved = sessionStorage.getItem(slot)
    if (saved) {
      sessionStorage.removeItem(slot)
      const spot = JSON.parse(saved)
      if (spot.page === page()) wanted = spot
    }
  } catch { /* 页面可能禁用了存储。 */ }
  function update() {
    if (pending) return
    pending = true
    requestAnimationFrame(() => {
      pending = false
      const target = wanted && find(wanted)
      if (target) {
        wanted = undefined
        target.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' })
      }
      const places: Extract<PreviewTell, { type: 'places' }>['places'] = Object.create(null)
      for (const { id, spot } of tracked) {
        const box = find(spot)?.getBoundingClientRect()
        places[id] = box?.width && box.height ? { x: box.left + box.width * spot.dx, y: box.top + box.height * spot.dy } : null
      }
      tell({ preview: 'tell', type: 'places', places })
    })
  }
  window.addEventListener('message', (event: MessageEvent<PreviewAsk>) => {
    const ask = event.data
    if (event.source !== parent || ask?.preview !== 'ask') return
    if (ask.type === 'picking') picking = ask.on
    if (ask.type === 'track') { tracked = ask.spots; update() }
    if (ask.type !== 'show') return
    const url = URL.parse(ask.spot.page, location.href)
    if (!url || url.origin !== location.origin || url.protocol !== location.protocol) return
    wanted = ask.spot
    if (page() !== ask.spot.page) {
      if (url.pathname !== location.pathname || url.search !== location.search) {
        try { sessionStorage.setItem(slot, JSON.stringify(wanted)) } catch { /* 禁用存储时仍可换页。 */ }
      }
      location.assign(url.href)
    }
    update()
  })
  function intercept(event: Event) {
    const key = event instanceof KeyboardEvent && event.key
    // 输入法选词时的 Esc 只是取消候选。
    if (event instanceof KeyboardEvent && key === 'Escape' && event.type === 'keydown' && !event.isComposing && event.keyCode !== 229) tell({ preview: 'tell', type: 'escape' })
    if (!picking || (key && !['Enter', ' ', 'Escape'].includes(key))) return
    event.stopImmediatePropagation()
    event.preventDefault()
    if (!(event.target instanceof Element) || !(event instanceof MouseEvent) || event.type !== 'click') return
    const node = event.target.closest('button,[role=button],a,label,input,select,textarea') ?? event.target
    const rect = node.getBoundingClientRect()
    const ratio = (n: number, size: number) => event.detail && size ? Math.min(1, Math.max(0, n / size)) : .5
    tell({ preview: 'tell', type: 'picked', spot: { page: page(), pageName: short(document.title) || page(),
      what: describe(node), path: pathOf(node), dx: ratio(event.clientX - rect.left, rect.width), dy: ratio(event.clientY - rect.top, rect.height) } })
  }
  for (const type of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick', 'submit', 'keydown', 'keypress', 'keyup']) {
    window.addEventListener(type, intercept, true)
  }
  for (const type of ['scroll', 'resize', 'hashchange', 'popstate']) window.addEventListener(type, update, true)
  for (const method of ['pushState', 'replaceState'] as const) {
    const original = history[method]
    history[method] = function (...args) { original.apply(this, args); update() }
  }
  const changes = new MutationObserver(update), sizes = new ResizeObserver(update)
  changes.observe(document.documentElement, { childList: true, attributes: true, subtree: true, characterData: true })
  sizes.observe(document.documentElement)
  window.addEventListener('pagehide', event => {
    if (!event.persisted) { changes.disconnect(); sizes.disconnect() }
  })
  function ready() {
    tell({ preview: 'tell', type: 'ready' })
    update()
  }
  window.addEventListener('pageshow', event => { if (event.persisted) ready() })
  ready()
}
