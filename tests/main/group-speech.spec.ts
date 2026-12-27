import childProcess, { type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { standaloneFixture } from './monitor-standalone-fixture.ts'

afterEach(() => vi.restoreAllMocks())

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'group-speech-'))
  onTestFinished(() => rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }))
  const host = await standaloneFixture(home)
  onTestFinished(host.dispose)
  const spawn = vi.spyOn(childProcess, 'spawn')
  function helper() {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(),
      send(type: string, text?: string) { this.stdout.write(JSON.stringify({ type, text }) + '\n') },
      close(code = 0) { this.stdout.end(); this.emit('close', code) },
    })
    spawn.mockReturnValueOnce(child as unknown as ChildProcess)
    return child
  }
  return { ...host, voice: host.bridge.dispatch!, helper, spawn }
}

it('仅主窗口能开关麦克风，等待授权、录音和收尾时都只允许一个助手', async () => {
  const { handlers, event, voice, helper, spawn } = await fixture()
  const listen = handlers.get('monitor:listen')!
  expect(await listen({ ...event, sender: {} }, 'start')).toBe('failed')
  expect(await listen(event, 'start', '多余参数')).toBe('failed')
  expect(spawn).not.toHaveBeenCalled()
  const child = helper()
  const started = voice.listen()
  expect(await voice.listen()).toBe('busy')
  child.send('ready')
  expect(await started).toBe('ok')
  expect(await voice.listen()).toBe('busy')
  expect(await listen({ ...event, senderFrame: {} }, 'stop')).toBe('failed')
  expect(child.stdin.writableEnded).toBe(false)
  const heard = voice.stopListening()
  expect(child.stdin.read().toString()).toBe('stop\n')
  expect(await voice.listen()).toBe('busy')
  expect(spawn).toHaveBeenCalledTimes(1)
  expect(spawn.mock.calls[0]![0]).toMatch(/\/MacOS\/group-speech$/u)
  child.send('final', '')
  child.close()
  expect(await heard).toEqual({ text: '' })
})

it.each(['denied', 'unavailable', 'failed'])('助手回 %s 时交回对应原因并释放名额', async status => {
  const { voice, helper } = await fixture()
  const child = helper()
  const started = voice.listen()
  child.send(status)
  child.close()
  expect(await started).toBe(status)
  expect(await voice.stopListening()).toBe('failed')
  const next = helper()
  const again = voice.listen()
  next.send('ready')
  expect(await again).toBe('ok')
  next.close(1)
})

it('按整段推送跨块的中文，取消订阅后不再推送，停止只交回修正后的最终文字', async () => {
  const { voice, helper } = await fixture()
  const receive = vi.fn()
  const unsubscribe = voice.onHearing(receive)
  const child = helper()
  const started = voice.listen()
  const buffer = Buffer.from('{"type":"ready"}\n{"type":"partial","text":"你"}\n{"type":"partial","text":"你好"}\n')
  const split = buffer.indexOf('你') + 1
  child.stdout.write(buffer.subarray(0, split))
  expect(await started).toBe('ok')
  expect(receive).not.toHaveBeenCalled()
  child.stdout.write(buffer.subarray(split))
  expect(receive.mock.calls).toEqual([['你', false], ['你好', false]])
  unsubscribe()
  child.send('partial', '你好阿')
  expect(receive).toHaveBeenCalledTimes(2)
  const heard = voice.stopListening()
  child.send('final', '你好啊！')
  child.close()
  expect(await heard).toEqual({ text: '你好啊！' })
  expect(await voice.stopListening()).toBe('failed')
})

it('助手到时自动停下，告诉窗口收尾，稍后点停止仍可取回最终文字一次', async () => {
  const { voice, helper } = await fixture()
  const receive = vi.fn()
  voice.onHearing(receive)
  const child = helper()
  const started = voice.listen()
  child.send('ready')
  child.send('final', '全部听写内容')
  child.close()
  expect(await started).toBe('ok')
  await vi.waitFor(() => expect(receive).toHaveBeenLastCalledWith('全部听写内容', true))
  expect(await voice.stopListening()).toEqual({ text: '全部听写内容' })
  expect(await voice.stopListening()).toBe('failed')
})

it('窗口藏到菜单栏时照常停下话筒，告诉页面收尾，再打开时能取回整段文字', async () => {
  const { voice, helper, window } = await fixture()
  const receive = vi.fn()
  voice.onHearing(receive)
  const child = helper()
  const started = voice.listen()
  child.send('ready')
  expect(await started).toBe('ok')
  child.send('partial', '先记')
  window.close()
  expect(child.stdin.read()?.toString()).toBe('stop\n')
  expect(child.kill).not.toHaveBeenCalled()
  // 助手退出前又关一次窗、或点了停止，都不再重复关输入。
  const write = vi.spyOn(child.stdin, 'end')
  window.close()
  const early = voice.stopListening()
  expect(write).not.toHaveBeenCalled()
  child.send('final', '先记一下')
  child.close()
  expect(await early).toEqual({ text: '先记一下' })
})

it('启动失败、录音中断或收尾时异常退出都回 failed，不拿中间文字当结果', async () => {
  const { voice, helper, spawn } = await fixture()
  spawn.mockImplementationOnce(() => { throw new Error('spawn EPERM') })
  expect(await voice.listen()).toBe('failed')
  const missing = helper()
  const starting = voice.listen()
  missing.emit('error', new Error('ENOENT'))
  missing.close(-2)
  expect(await starting).toBe('failed')
  const lost = helper()
  const start = voice.listen()
  lost.send('ready')
  expect(await start).toBe('ok')
  lost.send('partial', '半句')
  lost.close()
  expect(await voice.stopListening()).toBe('failed')
  const interrupted = helper()
  const retry = voice.listen()
  interrupted.send('ready')
  expect(await retry).toBe('ok')
  const heard = voice.stopListening()
  interrupted.send('final', '未正常退出')
  interrupted.close(1)
  expect(await heard).toBe('failed')
})

it.each(['窗口销毁', '窗口崩溃', '重新加载', '退出应用'])('%s 时停止助手，丢弃迟到的文字', async action => {
  const { app, window, voice, helper } = await fixture()
  const child = helper()
  const receive = vi.fn()
  voice.onHearing(receive)
  const started = voice.listen()
  child.send('ready')
  expect(await started).toBe('ok')
  if (action === '退出应用') app.emit('before-quit', { preventDefault() {} })
  if (action === '窗口销毁') window.emit('closed')
  if (action === '窗口崩溃') window.webContents.emit('render-process-gone', {}, { reason: 'clean-exit' })
  if (action === '重新加载') window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
  expect(child.kill).toHaveBeenCalledOnce()
  child.send('partial', '不再显示')
  child.send('final', '不再保留')
  child.close()
  expect(receive).not.toHaveBeenCalled()
  expect(await voice.stopListening()).toBe('failed')
})

it('权限弹窗还没回答时退出也终止助手，结束启动请求', async () => {
  const { app, voice, helper } = await fixture()
  const child = helper()
  const started = voice.listen()
  app.emit('before-quit', { preventDefault() {} })
  expect(child.kill).toHaveBeenCalledOnce()
  child.close()
  expect(await started).toBe('failed')
  expect(await voice.listen()).toBe('failed')
})
