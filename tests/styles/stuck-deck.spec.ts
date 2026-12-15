import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'

const rules = (file: string) => parseRules(readFileSync('src/renderer/' + file, 'utf8'))
const layout = rules('workbench/WorkbenchShell.module.css')
const colors = rules('theme/workbench-hud.css')
const properties = (sheet: typeof layout, selector: string) => Object.fromEntries(
  sheet.filter(rule => rule.selectors.includes(selector)).flatMap(rule => rule.declarations))

it.each(['', "[data-theme='night']"])('keeps the deck bounded and opaque with a separate card scroller in theme %s', theme => {
  const deck = properties(layout, '.stuckDeck')
  expect(deck).toMatchObject({ display: 'flex', 'flex-direction': 'column', 'min-height': '0', overflow: 'hidden',
    'box-sizing': 'border-box', background: 'var(--dsh-scope-bg)', 'border-bottom': '1px solid var(--dsh-scope-ink)' })
  expect(deck['max-height']).toMatch(/\d+%/)
  const palette = properties(colors, '[data-dsh-workbench][data-monitor]' + theme)
  expect(palette['--dsh-scope-bg']).toMatch(/^rgb\(\d+, \d+, \d+\)$/)
  expect(palette['--dsh-scope-bg']).not.toBe(palette['--dsh-scope-ink'])
  expect(properties(layout, '.stuckList')).toMatchObject({ 'min-height': '0', 'overflow-y': 'auto',
    'grid-auto-rows': 'max-content', 'overscroll-behavior': 'contain' })
  expect(properties(layout, '.stuckDeck > .stackFold').flex).toBe('none')
})
