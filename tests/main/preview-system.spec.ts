import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { reapPreviews, rememberGroup, stopGroup } from '../../src/main/preview-process.ts'
import { findPage, groupListeners } from '../../src/main/preview-web.ts'

const ps = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'pgid=,lstart='])
const noPs = (ps.error as NodeJS.ErrnoException)?.code === 'EPERM'
async function fixture(code: string) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'preview-group-')))
  const child = spawn(process.execPath, ['-e', code], { detached: true, cwd: home, env: { HOME: home } })
  onTestFinished(async () => {
    await stopGroup(child.pid!)
    await rm(home, { recursive: true, force: true })
  })
  return { home, child }
}

it.skipIf(noPs)('真实进程恢复先拒绝过期记录，再按组长和时间回收正确的一份', async () => {
  const { home, child } = await fixture('setInterval(()=>{},1000)')
  const pid = child.pid!
  const file = await rememberGroup(home, pid)
  const record = await readFile(file, 'utf8')
  await writeFile(file, JSON.stringify({ pid, stamp: '另一个进程' }))
  await reapPreviews(home)
  expect(process.kill(pid, 0)).toBe(true)
  await writeFile(file, record)
  await reapPreviews(home)
  expect(() => process.kill(pid, 0)).toThrow()
})
// 找端口用的是 macOS 自带的 /usr/sbin/lsof。
it.runIf(process.platform === 'darwin')('真实进程组监听两个端口，优先使用返回网页的那个', async context => {
  const { child } = await fixture(`
    const {createServer} = require('node:http')
    const make = type => new Promise(resolve => {
      const server = createServer((req,res)=>{res.writeHead(200, {'content-type':type}); res.end(type==='text/html'?'<html></html>':'{}')})
      server.on('error', error => { console.log(error.code); process.exit(1) })
      server.listen(0,'127.0.0.1',()=>resolve('http://127.0.0.1:'+server.address().port+'/'))
    })
    Promise.all([make('application/json'), make('text/html')]).then(urls=>console.log(urls.join(' ')))
  `)
  const line = String((await once(child.stdout!, 'data'))[0]).trim()
  if (line === 'EPERM') context.skip('沙箱禁止监听回环端口')
  const [, page] = line.split(' ')
  expect(page).toBeTruthy()
  await vi.waitFor(async () => {
    const { signal } = new AbortController()
    expect(await findPage(await groupListeners(child.pid!, signal), line, signal)).toBe(page)
  }, { timeout: 5000 })
})
