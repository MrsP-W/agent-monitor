// @vitest-environment jsdom
import { JSDOM } from 'jsdom'
import { expect, it, vi } from 'vitest'
import { installPreviewPage } from '../../src/main/preview-page.ts'

it('重复注入、来源过滤、写意见拦截、滚动追踪、路由切换和恢复操作', async () => {
  document.body.innerHTML = '<form><button data-testid="buy" type="button"><span>买一件</span></button><input type="password" value="不能回传"></form>'
  const button = document.querySelector('button')!, form = document.querySelector('form')!, input = document.querySelector('input')!
  const messages = vi.spyOn(window, 'postMessage').mockImplementation(() => {})
  const tell = (type: string) => messages.mock.calls.map(call => call[0]).filter(item => item.type === type)
  const ask = (type: string, payload: object, source: Window | null = window) =>
    window.dispatchEvent(new MessageEvent('message', { source, data: { preview: 'ask', type, ...payload } }))
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
  const click = vi.fn()
  button.addEventListener('click', click)
  const inject = () => window.eval('(' + installPreviewPage.toString() + ')()')
  inject()
  inject()
  expect(tell('ready')).toHaveLength(1)
  ask('picking', { on: true }, null)
  button.click()
  expect(click).toHaveBeenCalledTimes(1)
  ask('picking', { on: true })
  expect(form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))).toBe(false)
  expect(button.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))).toBe(false)
  expect(button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))).toBe(false)
  button.querySelector('span')!.click()
  expect(click).toHaveBeenCalledTimes(1)
  const spot = tell('picked')[0].spot
  expect(spot).toMatchObject({ what: '「买一件」按钮', dx: .5, dy: .5 })
  expect(spot.path).toContain('data-testid')
  input.click()
  expect(JSON.stringify(tell('picked'))).not.toContain('不能回传')
  expect(tell('picked')[1].spot.what).toBe('密码框')
  button.getBoundingClientRect = () => new DOMRect(1, 2, 80, 40)
  button.scrollIntoView = vi.fn()
  ask('track', { spots: [{ id: 'a', spot }] })
  ask('show', { spot })
  window.dispatchEvent(new Event('scroll'))
  window.dispatchEvent(new Event('resize'))
  await frame()
  expect(button.scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'center', inline: 'nearest' })
  expect(tell('places')).toHaveLength(1)
  expect(tell('places')[0].places.a).toEqual({ x: 41, y: 22 })
  history.pushState({}, '', '/other')
  await frame()
  expect(tell('places').at(-1).places.a).toBeNull()
  history.replaceState({}, '', spot.page)
  form.prepend(document.createElement('button'))
  await frame()
  expect(tell('places').at(-1).places.a).toEqual({ x: 41, y: 22 })
  // 在页面自己的输入框里选词时按 Esc，不算要退出。
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true }))
  expect(tell('escape')).toHaveLength(0)
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
  expect(tell('escape')).toHaveLength(1)
  ask('picking', { on: false })
  button.click()
  expect(click).toHaveBeenCalledTimes(2)
  button.remove()
  await Promise.resolve()
  await frame()
  expect(tell('places').at(-1).places.a).toBeNull()
  window.dispatchEvent(new PageTransitionEvent('pagehide'))
  messages.mockRestore()
})

it('单页应用换路由后整页跳回原地址，新文档发 ready 并在元素出现时立刻滚到位', async () => {
  const url = 'http://localhost:3000/item?id=2#details'
  const messages = vi.fn(), assign = vi.fn()
  const create = (address: string) => {
    const { window: page } = new JSDOM('<!doctype html><html style="scroll-behavior:smooth"><body></body></html>',
      { url: address, runScripts: 'outside-only', pretendToBeVisual: true })
    page.postMessage = messages
    // jsdom 没有跨文档导航。记录 assign，按它给的地址新建文档并传递同一标签页的会话存储。
    const inject = page.Function('location', 'ResizeObserver', '(' + installPreviewPage.toString() + ')()')
    const location = new Proxy({ assign }, { get: (_, key) => key === 'assign' ? assign : Reflect.get(page.location, key) })
    return { page, inject: () => inject(location, ResizeObserver),
      frame: () => new Promise(resolve => page.requestAnimationFrame(resolve)) }
  }
  const first = create(url)
  first.inject()
  first.page.history.pushState({}, '', '/other')
  const spot = { page: '/item?id=2#details', path: '#target', dx: .5, dy: .5 }
  first.page.dispatchEvent(new first.page.MessageEvent('message', { source: first.page,
    data: { preview: 'ask', type: 'show', spot } }))
  expect(assign).toHaveBeenCalledExactlyOnceWith(url)
  const next = create(assign.mock.calls[0]![0])
  for (const key of Object.keys(first.page.sessionStorage)) next.page.sessionStorage.setItem(key, first.page.sessionStorage.getItem(key)!)
  first.page.close()
  next.inject()
  next.inject()
  const ready = () => messages.mock.calls.filter(([message]) => message.type === 'ready')
  expect(ready()).toHaveLength(2)
  await next.frame()
  const target = next.page.document.createElement('button')
  target.id = 'target'
  target.scrollIntoView = vi.fn()
  next.page.document.body.append(target)
  await Promise.resolve()
  await next.frame()
  expect(target.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ behavior: 'instant', block: 'center', inline: 'nearest' })
  expect(next.page.sessionStorage.length).toBe(0)
  next.page.dispatchEvent(new next.page.PageTransitionEvent('pageshow', { persisted: true }))
  expect(ready()).toHaveLength(3)
  next.page.close()
})
