import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { extname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { loopbackHtml, serveLoopback } from './autoloop.ts'

const types: Record<string, string> = {
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', mp4: 'video/mp4', mp3: 'audio/mpeg', wasm: 'application/wasm',
}

export async function staticFile(root: string, url: string) {
  const path = decodeURIComponent(url.split(/[?#]/u)[0]!)
  if (!path.startsWith('/') || /[\\\0]/u.test(path) || path.split('/').some(part => part.startsWith('.'))) throw new Error('无效路径')
  const file = join(root, path, path.endsWith('/') ? 'index.html' : '')
  if (await realpath(file) !== file) throw new Error('不跟随链接')
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || await realpath(file) !== file) throw new Error('无效文件')
    const current = await stat(file)
    if (info.dev !== current.dev || info.ino !== current.ino) throw new Error('文件已变动')
    return { handle, type: types[extname(file).slice(1).toLowerCase()] ?? 'application/octet-stream' }
  } catch (error) { await handle.close(); throw error }
}

export function staticSite(root: string) {
  return serveLoopback(async (req, res) => {
    if (req.headers.host !== '127.0.0.1:' + req.socket.localPort || !['GET', 'HEAD'].includes(req.method ?? '')) {
      res.writeHead(403).end()
      return
    }
    const file = await staticFile(root, req.url ?? '').catch(() => null)
    if (!file) { res.writeHead(404).end(); return }
    res.writeHead(200, { 'Content-Type': file.type + (/^(?:text|application\/json)/u.test(file.type) ? '; charset=utf-8' : ''), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
    if (req.method === 'HEAD') { await file.handle.close(); res.end(); return }
    await pipeline(file.handle.createReadStream(), res).catch(() => {})
  })
}

/** 每个端口对应可用的本机入口。仅绑定内网地址的后端可以接收页面请求，但不作为预览入口。 */
type Listeners = Map<number, Set<string>>

export function ownedListeners(pid: number, output: string): Listeners {
  const listeners: Listeners = new Map()
  const others = new Set<number>()
  let own = false
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) own = false
    if (line.startsWith('g')) own = line === 'g' + pid
    const match = /^n(.+):(\d+)$/u.exec(line)
    if (!match) continue
    const host = match[1], port = Number(match[2])
    if (!own) { others.add(port); continue }
    const hosts = listeners.get(port) ?? new Set<string>()
    listeners.set(port, hosts)
    if (host === '*' || host === '0.0.0.0' || host === '[::]' || host === '127.0.0.1' || host === '[::1]') {
      hosts.add('localhost')
      if (host !== '[::1]') hosts.add('127.0.0.1')
      if (host === '*' || host === '[::]' || host === '[::1]') hosts.add('[::1]')
    }
  }
  // 同一端口的 IPv4 和 IPv6 监听者可能分属不同进程组，不能只查询本组。
  for (const port of others) listeners.delete(port)
  return listeners
}

const run = promisify(execFile)
export async function groupListeners(pid: number, signal: AbortSignal) {
  const { stdout } = await run('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpgfn'],
    { signal, timeout: 2000 }).catch(() => ({ stdout: '' }))
  return ownedListeners(pid, stdout)
}

export function previewUrls(output: string, listeners: Listeners) {
  const urls = new Set<string>(), localhost = new Set<number>()
  for (const [raw] of output.matchAll(/http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0|\[::\]):\d+(?:\/[^\s"'<>]*)?/giu)) {
    const url = URL.parse(raw)
    if (!url) continue
    const port = Number(url.port || 80)
    if (url.hostname === '0.0.0.0' || url.hostname === '[::]') url.hostname = 'localhost'
    if (!listeners.get(port)?.has(url.hostname)) continue
    if (url.hostname === 'localhost') localhost.add(port)
    urls.add(url.href)
  }
  for (const [port, hosts] of listeners) {
    for (const host of hosts) urls.add(new URL('http://' + host + ':' + port).href)
  }
  return [...urls].filter(raw => {
    const url = new URL(raw)
    return url.hostname === 'localhost' || !localhost.has(Number(url.port || 80))
  })
}

export async function findPage(listeners: Listeners, output: string, signal: AbortSignal) {
  const urls = previewUrls(output, listeners)
  const ports = new Map<number, string[]>()
  for (const raw of urls) {
    const port = Number(new URL(raw).port || 80)
    const candidates = ports.get(port) ?? []
    candidates.push(raw)
    ports.set(port, candidates)
  }
  // 不同端口并行判断。同一端口先试日志中的地址，没有提示就先试 localhost。
  const pages = await Promise.all([...ports.values()].map(async candidates => {
    for (const url of candidates) {
      if (signal.aborted) break
      if (await loopbackHtml(url, signal)) return url
    }
  }))
  return urls.find(url => pages.includes(url))
}
