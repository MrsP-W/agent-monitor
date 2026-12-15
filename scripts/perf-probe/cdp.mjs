// 两个采样入口共用本机调试连接，每个请求按编号匹配响应。
export async function connect(port, type) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`)
  const targets = await response.json()
  const target = targets.find(item => item.type === type && (type !== 'page' || item.url.endsWith('/renderer.html')))
  if (!target) throw new Error(`端口 ${port} 上找不到应用的 ${type} 调试目标`)
  const socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.onopen = resolve
    socket.onerror = () => reject(new Error('调试连接失败'))
  })
  let id = 0
  const pending = new Map()
  socket.onclose = () => {
    for (const request of pending.values()) request.reject(new Error('调试连接已关闭'))
    pending.clear()
  }
  socket.onmessage = event => {
    const message = JSON.parse(event.data)
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message.result)
  }
  function send(method, params = {}) {
    const request = Promise.withResolvers()
    pending.set(++id, request)
    socket.send(JSON.stringify({ id, method, params }))
    return request.promise
  }
  async function evaluate(expression) {
    const response = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (response.exceptionDetails) throw new Error(response.exceptionDetails.exception?.description ?? response.exceptionDetails.text)
    return response.result.value
  }
  return { send, evaluate, close: () => socket.close() }
}

export function seconds(value = '120') {
  const duration = Number(value)
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('采样秒数必须大于零')
  return duration
}
