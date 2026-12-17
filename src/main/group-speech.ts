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
  discarded: boolean
}

export class GroupSpeech {
  private current: Recording | undefined
  private automatic: GroupHeard = 'failed'

  async listen(onHearing: (text: string, done: boolean) => void): Promise<GroupListen> {
    if (this.current) return 'busy'
    this.automatic = 'failed'
    let child: ReturnType<typeof launch>
    try { child = launch() } catch { return 'failed' }
    const started = Promise.withResolvers<GroupListen>()
    const recording: Recording = { child, heard: Promise.withResolvers(), stopping: false, discarded: false }
    this.current = recording
    let ready = false
    let status: GroupListen = 'failed'
    let result: GroupHeard = 'failed'
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (recording.discarded) return
      let message: { type?: unknown; text?: unknown } | null
      try { message = JSON.parse(line) } catch { this.dispose(); return }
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
          return
        case 'partial':
        case 'final':
          if (!ready || typeof message.text !== 'string') break
          if (message.type === 'partial') onHearing(message.text, false)
          else result = { text: message.text }
          return
      }
      this.dispose()
    })
    // 自动停下时管道可能已关闭，以助手最后一行和退出状态为准。
    child.stdin.on('error', () => {})
    lines.on('error', () => this.dispose())
    child.on('error', () => { recording.discarded = true })
    child.once('close', code => {
      this.current = undefined
      const clean = !recording.discarded && code === 0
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
    if (!recording.stopping) {
      recording.stopping = true
      recording.child.stdin.end('stop\n')
    }
    return recording.heard.promise
  }

  dispose() {
    this.automatic = 'failed'
    const recording = this.current
    if (!recording || recording.discarded) return
    recording.discarded = true
    recording.child.kill()
  }
}
