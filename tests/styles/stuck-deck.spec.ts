import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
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

// 防什么：外接屏上一张卡片拉满整栏，文字在最左、按钮在最右，中间空着大半个屏幕。
it('等你处理的卡片：栏宽了并排放，只有一张时不拉满；放不下时底边淡出，看得出下面还有', () => {
  expect(properties(layout, '.stuckList')['grid-template-columns']).toBe('repeat(auto-fit, minmax(min(100%, 410px), 1fr))')
  // 只有一张时，收着才限宽；点开回答区就占满，里面的选项和输入框要用地方。
  expect(parseFloat(properties(layout, '.stuckList > :only-child:not(:has(> .hubAnswer))')['max-width']!)).toBeLessThanOrEqual(760)
  expect(properties(layout, '.stuckList > :only-child')).toEqual({})
  expect(properties(layout, '.stuckDeck > .stackFold')).toMatchObject({ 'align-self': 'flex-start', 'max-width': '100%' })
  for (const [file, box] of [['workbench/WorkbenchShell.module.css', '.stuckList'], ['workbench/dispatch/DispatchWave.module.css', '.lists']] as const)
    expect(properties(rules(file), box).composes, box).toMatch(/^moreBelow from '\.{1,2}\/MoreBelow\.module\.css'$/u)
  expect(properties(rules('workbench/MoreBelow.module.css'), '.moreBelow')).toMatchObject({ 'animation-timeline': 'scroll(self)' })
  // 点开回答区的那张卡片占满整行，不让旁边短卡下面空出一大块；不用 dense 乱序，键盘往下走的次序不变。
  expect(properties(layout, '.stuckCard:has(> .hubAnswer)')['grid-column']).toBe('1 / -1')
  expect(properties(layout, '.stuckList')['grid-auto-flow'] ?? '').not.toContain('dense')
})

// 防什么：composes 从哪个文件取，打包时就把那个文件整份再放一遍：样式多出一大截，先后顺序也会变，别处的写法可能被盖掉。
it('composes 只从小文件里取', () => {
  const folder = 'src/renderer/workbench/', big: string[] = []
  for (const name of readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.module.css')))
    for (const [, from] of readFileSync(folder + name, 'utf8').matchAll(/composes:[^;]* from '([^']+)'/gu))
      if (statSync(join(dirname(folder + name), from!)).size > 4_000) big.push(`${name} ← ${from}`)
  // 欠着的两处，只许减少。
  expect(big, '把要共用的写法放进单独的小文件，或在组件里写两个类名').toEqual(['ModelSettings.module.css ← ./WorkbenchShell.module.css', 'ModelSettings.module.css ← ./WorkbenchShell.module.css'])
})
