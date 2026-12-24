import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const root = new URL('../../src/renderer/workbench/', import.meta.url)
const read = (path: string) => readFileSync(new URL(path, root), 'utf8')

it('输入框的高度由样式跟着字走：窗口宽窄、提示文字变了也对，不在打字时另算', () => {
  expect(read('DispatchThings.module.css')).toMatch(/^\.card \.composer textarea \{ field-sizing: content;/mu)
  expect(read('DispatchCommittee.module.css')).toMatch(/^\.body \.idea textarea \{ field-sizing: content;/mu)
  const own = readdirSync(root).filter(name => /^Dispatch\w*\.tsx$/u.test(name) && /style\.height = /u.test(read(name)))
  expect(own, '输入框别用脚本量高度，样式里写 field-sizing: content').toEqual([])
})

it('窄栏里「动手做／只看不改」独占一行，其余按钮同一行；又窄又矮时排回一行', () => {
  const sheet = read('DispatchThings.module.css'), narrow = sheet.slice(sheet.indexOf('@container card (max-width: 560px)')), short = sheet.slice(sheet.indexOf('@media (max-height: 640px)'))
  expect(narrow).toMatch(/\.tools > \[role='radiogroup'\] \{[^}]*order: -2/u)
  expect(narrow).toMatch(/\.tools::before \{ content: ''; flex: 0 0 100%; order: -1; \}/u)
  expect(narrow, '不靠按比例留白把按钮挤下去，换个宽度就挤不动').not.toMatch(/radiogroup'\] \{[^}]*margin:[^;]*%/u)
  expect(short).toMatch(/\.tools::before \{ display: none; \}/u)
  expect(short).toMatch(/\.tools > \[role='radiogroup'\] \{ order: 0;/u)
})
