import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { isComposing, isEscape } from '../../src/renderer/workbench/monitor/keys.ts'

it('输入法正在选词时的 Esc 只是取消候选，不算按了 Esc', () => {
  const key = (more: Partial<KeyboardEvent>) => ({ key: 'Escape', isComposing: false, keyCode: 27, ...more }) as KeyboardEvent
  expect([isEscape(key({})), isEscape(key({ isComposing: true })), isEscape(key({ keyCode: 229 })), isEscape(key({ key: 'Enter', keyCode: 13 }))]).toEqual([true, false, false, false])
  // React 的事件把原来的那个包在里面。
  expect(isComposing({ nativeEvent: key({ isComposing: true }) })).toBe(true)
})

it('工作台里判断 Esc 只走 monitor/keys.ts 的 isEscape：自己比 event.key 会漏掉输入法选词，选到一半就退出页面', () => {
  const root = join(import.meta.dirname, '../../src/renderer/workbench')
  const found = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(file => /\.tsx?$/u.test(file) && !file.startsWith('vendor') && file !== join('monitor', 'keys.ts'))
    .filter(file => /['"]Escape['"]/u.test(readFileSync(join(root, file), 'utf8')))
  expect(found, '请改用 isEscape(event)').toEqual([])
})
