import { createHash, hash } from 'node:crypto'
import { expect, it } from 'vitest'
import { installHashProbe } from '../../scripts/perf-probe/hashsrc.mjs'

it('探针按实际输入字节统计单次和流式 SHA-256，停止后恢复原函数', () => {
  const original = hash
  const digest = original('sha256', '旧题')
  installHashProbe()
  const probe = Reflect.get(globalThis, '__monitorHashProbe')
  try {
    function contentGeneration() { return hash('sha256', '旧题') }
    expect(contentGeneration()).toBe(digest)
    hash('sha256', new Uint16Array([42, 43]))
    createHash('sha256').update('甲').digest()
    hash('sha512', '其他算法')
    expect(probe.bytes).toEqual({ contentGeneration: 6, readListedWindow: 0, other: 7 })
  } finally { probe.stop() }
  expect(hash).toBe(original)
})
