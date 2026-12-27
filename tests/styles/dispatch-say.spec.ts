import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const root = new URL('../../src/renderer/workbench/', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')

it('输入框的高度由样式跟着字走：窗口宽窄、提示文字变了也对，不在打字时另算', () => {
  expect(read('DispatchCommittee.module.css')).toMatch(/^\.body \.idea textarea \{ field-sizing: content;/mu)
  const own = readdirSync(root).filter(name => /^Dispatch\w*\.tsx$/u.test(name) && /style\.height = /u.test(read(name)))
  expect(own, '输入框别用脚本量高度，样式里写 field-sizing: content').toEqual([])
})
