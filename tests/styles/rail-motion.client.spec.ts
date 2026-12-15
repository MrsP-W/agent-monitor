import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'

it('switches off every rail animation under prefers-reduced-motion', () => {
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  const moving = parseRules(sheet).filter(rule => rule.selectors.some(selector => /\.(usage[A-Z]\w*|navItem|mark|rail)(?![\w-])/u.test(selector))
    && rule.declarations.some(([property, value]) => (property.startsWith('animation') || property.startsWith('transition')) && !value.startsWith('none')))
  expect(moving.map(rule => rule.selectors.join(', ')),
    '侧栏新增了动画或过渡：把它加进样式表里侧栏的 prefers-reduced-motion 规则，再更新这份清单').toEqual(['.usageRun[data-on]::before'])
  expect(sheet).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*\.usageRun\[data-on\]::before \{ animation: none; \}\s*\}/u)
})
