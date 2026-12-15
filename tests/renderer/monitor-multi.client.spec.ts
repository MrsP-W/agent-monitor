// @vitest-environment jsdom
import { waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { startMonitor } from '../../src/renderer/workbench/start-monitor.ts'
import { MONITOR_READ_MAX, type MonitorSnapshot } from '../../src/renderer/workbench/monitor/model.ts'

it('deduplicates a Codex reply when its higher-priority copy arrives in a window-sized append', async () => {
  vi.useFakeTimers()
  const path = '/stream'
  const id = 'codex:' + path
  const row = (type: string, payload: object) => JSON.stringify({ type, timestamp: Date.now(), payload }) + '\n'
  const pad = (rows: string) => rows.trimEnd().padEnd(MONITOR_READ_MAX - 1, ' ') + '\n'
  const reply = (message: string) => row('event_msg', { type: 'agent_message', message })
  let body = Buffer.from(row('session_meta', { id: 'rollout' }))
  let wake = () => {}
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    files: async () => [{ product: 'codex', path, identity: path, size: body.length, stamp: String(body.length) }],
    read: async (_path: string, offset: number, max: number) => {
      const bytes = body.subarray(offset, offset + max)
      return { data: bytes, bytes: bytes.length, version: String(body.length), size: body.length }
    },
    usage: async () => null, readText: async () => null, subscribe: (listener: () => void) => { wake = listener; return () => {} },
  } })
  let latest: MonitorSnapshot = { sessions: [], running: 0 }
  const stop = startMonitor((snapshot) => { latest = snapshot })
  const append = async (text: string) => {
    body = Buffer.concat([body, Buffer.from(text)])
    wake()
    await vi.advanceTimersByTimeAsync(0)
  }
  try {
    window.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: [id] }))
    await vi.advanceTimersByTimeAsync(0)
    await append(pad(row('event_msg', { type: 'user_message', message: 'prompt' })))
    await append(pad(reply('seen reply')))
    const seen = latest.conversations?.[id]?.messages?.find(m => m.text === 'seen reply')
    expect(seen).toBeDefined()
    await append(pad(row('response_item', { type: 'message', role: 'assistant', content: 'seen reply' }) + reply('new reply')))
    expect.soft(latest.conversations?.[id]?.messages?.filter(m => m.text === 'seen reply').map(m => m.id)).toEqual([seen!.id])
    expect.soft(latest.conversations?.[id]?.messages?.at(-1)?.text).toBe('new reply')
    await append(reply('arrives during trim'))
    expect(latest.conversations?.[id]?.messages?.some(m => m.text === 'prompt')).toBe(false)
    expect(latest.conversations?.[id]?.messages?.at(-1)?.text).toBe('arrives during trim')
    await append(Array.from({ length: 405 }, (_, i) => reply('batch ' + i)).join(''))
    expect(latest.conversations?.[id]?.messages).toHaveLength(400)
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('retains multiple active bodies after null and rejected reads, retries once, and discards replaced identities immediately', async () => {
  vi.useFakeTimers()
  const row = (text: string) => JSON.stringify({ type: 'assistant', timestamp: 1_780_000_000_000, message: { content: [{ type: 'text', text }] } }) + '\n'
  const paths = ['/selected', '/other']
  const [selected, other] = ['claude:/selected', 'claude:/other'] as const
  let body = Buffer.from(row('原有正文'))
  let identity = 'v1'
  let discoverable = true
  let health: 'ok' | 'error' = 'ok'
  let wake = () => {}
  let fail: 'body' | 'all' | undefined
  const calls = new Set<string>()
  const read = vi.fn(async (path: string, offset: number, max: number) => {
    if (fail === 'all' || (fail === 'body' && calls.has(path))) {
      if (path === '/selected') return null
      throw new Error('fixture EIO')
    }
    calls.add(path)
    const bytes = body.subarray(offset, offset + max)
    return { data: bytes, bytes: bytes.length, version: String(body.length), size: body.length }
  })
  vi.stubGlobal('dshDesktop', { generationMonitor: {
    usage: async () => null,
    health: async () => ({ codex: 'ok', antigravity: 'ok', claude: health }),
    files: async () => discoverable ? paths.map(path => ({ path, product: 'claude', identity, stamp: String(body.length), size: body.length })) : [],
    read, readText: async () => null, subscribe: (listener: () => void) => { wake = listener; return () => {} },
  } })
  let latest: MonitorSnapshot = { sessions: [], running: 0 }
  const stop = startMonitor((snapshot) => { latest = snapshot })
  const poll = async () => {
    calls.clear()
    read.mockClear()
    wake()
    await vi.advanceTimersByTimeAsync(0)
  }
  try {
    window.dispatchEvent(new CustomEvent('dsh:monitor-streams', { detail: [selected, other] }))
    await vi.advanceTimersByTimeAsync(0)
    const original = latest.conversations!
    expect(original[other]?.messages.map(item => item.text)).toEqual(['原有正文'])
    expect(original[selected]?.messages.map(item => item.text)).toEqual(['原有正文'])
    await poll()
    expect(read).not.toHaveBeenCalled()

    const offset = body.length
    body = Buffer.concat([body, Buffer.from(row('新增正文'))])
    // 同一轮里对话详情复用概要已读到的字节，只有概要那次读取会碰到主进程的失败。
    fail = 'all'
    await poll()
    expect(read.mock.calls.map(([, start]) => start)).toEqual([offset, offset])
    expect(latest.conversations?.[selected]?.error).toBe(true)
    expect(latest.conversations?.[other]?.error).toBe(true)
    expect(latest.conversations?.[selected]?.messages).toBe(original[selected]?.messages)
    expect(latest.conversations?.[other]?.messages).toBe(original[other]?.messages)

    fail = undefined
    await poll()
    expect(read.mock.calls.map(([, start]) => start)).toEqual([offset, offset])
    expect(latest.conversations?.[selected]?.error).toBeUndefined()
    expect(latest.conversations?.[other]?.error).toBeUndefined()
    for (const id of [selected, other]) {
      expect(latest.conversations?.[id]?.messages?.map(item => item.text)).toEqual(['原有正文', '新增正文'])
      expect(latest.conversations?.[id]?.messages?.[0]).toBe(original[id]?.messages[0])
    }
    await poll()
    expect(read).not.toHaveBeenCalled()

    identity = 'v2'
    body = Buffer.from(row('替换后的正文'))
    fail = 'all'
    await poll()
    expect(latest.conversations?.[other]?.error).toBe(true)
    expect(latest.conversations?.[selected]?.messages).toEqual([])
    expect(latest.conversations?.[other]?.messages).toEqual([])
    fail = undefined
    await poll()
    for (const id of [selected, other]) expect(latest.conversations?.[id]?.messages?.map(item => item.text)).toEqual(['替换后的正文'])

    const lastGood = latest.conversations?.[selected]?.messages
    discoverable = false
    health = 'error'
    await poll()
    expect(read).not.toHaveBeenCalled()
    expect(latest.conversations?.[selected]?.messages).toBe(lastGood)
    expect(latest.conversations?.[other]?.error).toBe(true)
    health = 'ok'
    await poll()
    expect(latest.conversations?.[selected]).toBeUndefined()
    expect(latest.conversations).toEqual({})
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})

it.each(['claude', 'antigravity'] as const)('二轮审查：%s 对话按 1.5 秒续扫前缀直到尾部来源核实', async product => {
  vi.useFakeTimers()
  const path = '/large', id = product + ':' + path
  const header = '{"cwd":"/work/a"}\n'
  let body = Buffer.from(header)
  let wake = () => {}
  const read = vi.fn(async (_path: string, offset: number, max: number) => {
    const bytes = body.subarray(offset, offset + max)
    return {data: bytes, bytes: bytes.length, version: String(body.length), size: body.length}
  })
  vi.stubGlobal('dshDesktop', {generationMonitor: {
    files: async () => [{product, path, identity: path, size: body.length, stamp: String(body.length)}],
    read, usage: async () => null, readText: async () => null, subscribe: (fn: () => void) => { wake = fn; return () => {} },
  }})
  let latest: MonitorSnapshot = {sessions: [], running: 0}
  const stop = startMonitor(snapshot => { latest = snapshot })
  try {
    await vi.advanceTimersByTimeAsync(0)
    const padding = '{}'.padEnd(100_000 - 1) + '\n'
    const last = JSON.stringify(product === 'claude'
      ? {type: 'assistant', timestamp: Date.now(), message: {content: [{type: 'text', text: '尾窗提问？'}]}}
      : {type: 'PLANNER_RESPONSE', source: 'MODEL', step_index: 8, timestamp: Date.now(), content: '尾窗提问？'}) + '\n'
    body = Buffer.from(header + padding.repeat(190) + last)
    wake()
    await vi.advanceTimersByTimeAsync(25_500)
    expect(latest.sessions[0]?.decisionMessage?.sourceCwd).toBe('/work/a')
    window.dispatchEvent(new CustomEvent('dsh:monitor-streams', {detail: [id]}))
    await vi.advanceTimersByTimeAsync(0)
    const question = () => latest.conversations?.[id]?.messages.at(-1)
    if (product === 'claude') expect(question()?.text).toBe('尾窗提问？')
    expect(question()?.sourceCwd).toBeUndefined()
    read.mockClear()
    await vi.advanceTimersByTimeAsync(1499)
    expect(read).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(read).toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(19_500)
    expect(question()?.sourceCwd).toBe('/work/a')
    read.mockClear()
    await vi.advanceTimersByTimeAsync(1500)
    expect(read).not.toHaveBeenCalled()
  } finally { stop(); vi.useRealTimers(); vi.unstubAllGlobals() }
})
