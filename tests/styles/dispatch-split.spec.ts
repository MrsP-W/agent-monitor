import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(`../../src/renderer/workbench/${path}`, import.meta.url), 'utf8')
const dispatch = read('DispatchPage.module.css')
const rule = (sheet: string, selector: string) => sheet.split('\n').find(line => line.startsWith(`${selector} {`)) ?? ''

it('页头保持统一高度，刻度线齐平', () => {
  expect(rule(dispatch, '.cHead')).toContain('min-height: 48px')
})

it('默认分工的每张卡自己量宽窄', () => {
  expect(dispatch).toMatch(/\.role \{[^}]*container-type: inline-size/u)
})
