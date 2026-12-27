import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { GroupHeard, GroupListen } from '../shared/dispatch.ts'

function launch() {
  // 由监控台直接启动包内助手，让系统沿用应用的权限归属。
  return spawn(join(__dirname, '../../MacOS/group-speech'), [], { stdio: ['pipe', 'pipe', 'ignore'] })
}

interface Recording {
  child: ReturnType<typeof launch>
  heard: PromiseWithResolvers<GroupHeard>
  stopping: boolean
  /** 已经叫助手停下（自己点停止或窗口藏起来），不再重复关输入。 */
  ended: boolean
  discarded: boolean
}

export class GroupSpeech {
  private current: Recording | undefined
  private automatic: GroupHeard = 'failed'

  constructor(private readonly onTrouble?: (...parts: unknown[]) => void) {}

  private report(...parts: unknown[]) {
    try { this.onTrouble?.(...parts) } catch { /* 不影响语音输入。 */ }
  }

  async listen(onHearing: (text: string, done: boolean) => void): Promise<GroupListen> {
    if (this.current) return 'busy'
    this.automatic = 'failed'
    let child: ReturnType<typeof launch>
    try { child = launch() } catch (error) { this.report('语音助手启动失败', error); return 'failed' }
    const started = Promise.withResolvers<GroupListen>()
    const recording: Recording = { child, heard: Promise.withResolvers(), stopping: false, ended: false, discarded: false }
    this.current = recording
    let ready = false
    let reported = false
    const fail = (...parts: unknown[]) => {
      if (reported) return
      reported = true
      this.report(...parts)
    }
    let status: GroupListen = 'failed'
    let result: GroupHeard = 'failed'
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (recording.discarded) return
      let message: { type?: unknown; text?: unknown } | null
      try { message = JSON.parse(line) } catch (error) { fail('语音助手输出异常', error); this.dispose(); return }
      switch (message?.type) {
        case 'ready':
          ready = true
          started.resolve('ok')
          return
        case 'denied':
        case 'unavailable':
          status = message.type
          return
        case 'failed':
          fail('语音助手识别失败')
          return
        case 'partial':
        case 'final':
          if (!ready || typeof message.text !== 'string') break
          if (message.type === 'partial') onHearing(message.text, false)
          else result = { text: message.text }
          return
      }
      fail('语音助手协议异常', typeof message?.type === 'string' ? message.type : 'unknown')
      this.dispose()
    })
    // 自动停下时管道可能已关闭，以助手最后一行和退出状态为准。
    child.stdin.on('error', () => {})
    lines.on('error', error => { fail('语音助手输出读取失败', error); this.dispose() })
    child.on('error', error => { recording.discarded = true; fail('语音助手进程错误', error) })
    child.once('close', (code, signal) => {
      this.current = undefined
      const clean = !recording.discarded && code === 0
      if (!recording.discarded) {
        if (code !== 0) fail('语音助手异常退出', code ?? signal ?? 'unknown')
        else if (ready && result === 'failed') fail('语音助手录音中断')
      }
      started.resolve(clean ? status : 'failed')
      const heard = clean ? result : 'failed'
      if (!recording.stopping) {
        this.automatic = heard
        // 自己停下的要告诉窗口收尾，不然一直显示在录音。
        if (ready && !recording.discarded) onHearing(heard === 'failed' ? '' : heard.text, true)
      }
      recording.heard.resolve(heard)
    })
    return started.promise
  }

  async stopListening(): Promise<GroupHeard> {
    const recording = this.current
    if (!recording) {
      // 五分钟到时助手自行退出，窗口下次点停止仍可取回整段文字。
      const result = this.automatic
      this.automatic = 'failed'
      return result
    }
    recording.stopping = true
    if (!recording.ended) { recording.ended = true; recording.child.stdin.end('stop\n') }
    return recording.heard.promise
  }

  /** 窗口藏起来时关掉话筒：像到时自己停下一样收尾，告诉窗口录音结束，窗口取字时仍拿到整段。 */
  end() {
    const recording = this.current
    if (!recording || recording.ended || recording.discarded) return
    recording.ended = true
    recording.child.stdin.end('stop\n')
  }

  dispose() {
    this.automatic = 'failed'
    const recording = this.current
    if (!recording || recording.discarded) return
    recording.discarded = true
    recording.child.kill()
  }
}
