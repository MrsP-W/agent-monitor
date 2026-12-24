/** 界面上给人读的字最小 12 号：样式表和调度中心的画布都算。 */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { packageStylesheets, parseRules } from './stylesheet-scan.ts'

const MIN = 12
/** 头像圆点里的一两个字母是图形，不是给人读的字。 */
const PICTURES = /\.ava\b/u

it('样式表里没有小于 12 号的字', () => {
  const small: string[] = []
  for (const file of packageStylesheets()) for (const { selectors, declarations } of parseRules(readFileSync(file, 'utf8'))) {
    for (const [property, value] of declarations) {
      if (!/^(?:font|font-size|--[\w-]*font[\w-]*)$/u.test(property)) continue
      // 简写里斜杠后面是行高；clamp、max 里取最小的那个数。
      const sizes = [...value.replace(/\/\s*[\d.]+(?:px)?/gu, '').matchAll(/(?<![\w.])([\d.]+)px/gu)].map(match => Number(match[1])).filter(size => size > 0)
      if (sizes.some(size => size < MIN) && !selectors.every(selector => PICTURES.test(selector))) small.push(`${file.split('/src/').at(-1)}: ${selectors.join(', ')} { ${property}: ${value} }`)
    }
  }
  expect(small, `这些字小于 ${MIN} 号，看不清：改成 ${MIN}px 或更大，靠颜色深浅分主次`).toEqual([])
})

it('调度中心画布上的字也不小于 12 号，字号只写在一处', () => {
  const source = readFileSync('src/renderer/workbench/dispatch/draw.ts', 'utf8')
  expect(Number(/^const TEXT = (\d+)$/mu.exec(source)?.[1])).toBeGreaterThanOrEqual(MIN)
  const literal = [...source.matchAll(/(\d+)px \$\{FONT\}/gu)].map(match => Number(match[1]))
  expect(literal.filter(size => size < MIN), '画字用 TEXT 这个字号，不要另写小号').toEqual([])
})
