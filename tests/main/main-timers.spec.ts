import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { expect, it } from 'vitest'

// In Electron's main process an unref'd timer may never wake the event loop. The autoloop poll stopped this way in 5.11.0:
// the menu bar count and new-request notifications went quiet while unit tests, which run in plain Node, still passed.
// Any `.unref(` in main-process code is refused, whatever the variable is called; only the listed non-timer uses pass.
const allowed = new Set([
  'src/main/direct-dispatch.ts: child.unref()', // 直接派出的子进程在监控台退出后继续工作。
  'src/main/chat.ts: child.unref()', // 强制停止期限已到，只释放 detached 子进程对事件循环的引用。
  'src/main/monitor-usage.ts: instance.unref()', // a worker_threads Worker, not a timer
])

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? sources(join(dir, entry.name))
    : /\.[cm]?[jt]s$/u.test(entry.name) ? [join(dir, entry.name)] : [])
}

it('keeps every main-process timer referenced', () => {
  const root = join(__dirname, '../..')
  const offenders = sources(join(root, 'src/main')).flatMap(file => readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//gu, block => block.replace(/[^\n]/gu, ' '))
    .split('\n').map((line, index) => ({ file: relative(root, file), code: line.replace(/\/\/.*$/u, '').trim(), index })))
    .filter(({ code }) => /\.unref\s*\??\.?\s*\(/u.test(code))
    .filter(({ file, code }) => !allowed.has(`${file}: ${code}`))
    .map(({ file, index, code }) => `${file}:${index + 1} ${code}`)
  expect(offenders, '主进程里不要对定时器调用 unref()：Electron 主进程中被 unref 的定时器可能不会触发。要停就在退出时 clearTimeout；确实不是定时器的，在本测试的 allowed 里登记并写明原因。').toEqual([])
})
