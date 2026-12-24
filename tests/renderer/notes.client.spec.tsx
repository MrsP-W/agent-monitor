// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { keepNotes, noteChanged, noteFailed, noteGone, resetNotes, useNotes } from '../../src/renderer/workbench/monitor/notes.ts'
import { notesDisk } from './notes-disk.ts'

const texts = new Map<string, string>()
const write = (id: string, text: string, now?: boolean) => act(async () => { if (text) texts.set(id, text); else texts.delete(id); noteChanged(`auto:${id}`, now) })
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
beforeEach(() => {
  vi.useFakeTimers(); resetNotes(); texts.clear()
  keepNotes('auto', { read: id => { const text = texts.get(id); return text ? { text } : null }, put: (id, value) => { if (typeof value.text !== 'string') throw new Error('认不出'); texts.set(id, texts.get(id) ?? value.text) } })
})
afterEach(() => { cleanup(); vi.useRealTimers() })
const open = async (disk: ReturnType<typeof notesDisk>) => { const page = renderHook(() => useNotes(disk.project)); await tick(0); return page }

it('停笔半秒存一次，清空马上删；内容没变不重复存', async () => {
  const disk = notesDisk()
  await open(disk)
  await write('甲', '一'); await tick(400); await write('甲', '一二'); await tick(400)
  expect(disk.project.saveNote).not.toHaveBeenCalled()
  await tick(100)
  expect(vi.mocked(disk.project.saveNote).mock.calls).toEqual([['auto:甲', { text: '一二' }]])
  await write('甲', '一二'); await tick(600)
  expect(disk.project.saveNote).toHaveBeenCalledTimes(1)
  await write('甲', '')
  expect(disk.project.saveNote).toHaveBeenLastCalledWith('auto:甲', null)
})

it.each([['关窗', () => window.dispatchEvent(new Event('pagehide'))], ['窗口收起', () => window.dispatchEvent(new Event('monitor-visible'))], ['切到别的页面', undefined]] as const)('%s时立刻存，不等半秒', async (_, leave) => {
  const disk = notesDisk(), page = await open(disk)
  await write('甲', '写了一半')
  await act(async () => { if (leave) leave(); else page.unmount() })
  expect(disk.saved.get('auto:甲')).toEqual({ text: '写了一半' })
})

it('存着的坏了一份：别处照常放回，坏的那份先不动', async () => {
  const disk = notesDisk({ 'auto:坏': { text: 3 }, 'auto:好': { text: '还在' }, '没见过:甲': { a: 1 }, 'auto:空': null })
  await open(disk)
  expect([...texts]).toEqual([['好', '还在']])
  await tick(1000)
  expect(disk.project.saveNote).not.toHaveBeenCalled()
})

it('没存上会记着，下次一起再存；存上了就收起', async () => {
  const disk = notesDisk()
  await open(disk)
  disk.broken = true
  await write('甲', '一'); await tick(500)
  expect(noteFailed('auto:甲')).toBe(true)
  disk.broken = false
  await write('乙', '二'); await tick(500)
  expect(noteFailed('auto:甲')).toBe(false)
  expect([...disk.saved.keys()].sort()).toEqual(['auto:乙', 'auto:甲'])
})

it('上次的读不出来时不存新的，免得盖掉；读得出来了两边都在', async () => {
  const disk = notesDisk({ 'auto:乙': { text: '上次的' } })
  disk.unread = true
  await open(disk)
  await write('甲', '新写的'); await tick(500)
  expect(noteFailed('auto:甲')).toBe(true)
  expect(disk.project.saveNote).not.toHaveBeenCalled()
  disk.unread = false
  await write('甲', '新写的字'); await tick(500)
  expect(noteFailed('auto:甲')).toBe(false)
  expect(texts.get('乙')).toBe('上次的')
  expect(disk.saved.get('auto:甲')).toEqual({ text: '新写的字' })
})

it('还没读回来他就不要了的，读回来也不放，存着的一起删', async () => {
  const disk = notesDisk({ 'auto:甲': { text: '旧的' } })
  noteGone('auto:甲')
  await open(disk)
  expect(texts.size).toBe(0)
  expect(disk.saved.size).toBe(0)
})
