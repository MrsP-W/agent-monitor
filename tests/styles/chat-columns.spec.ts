import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'

const rules = parseRules(readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8'))
/** 对话栏里装一条消息、一组工具记录和标题行的那几个盒子。 */
const boxes = /\.(?:chatViewport|chatMessage|toolGroup|chatInjected|runHead|runName|streamRunning|streamRunningList)(?![\w-])/u

// 防什么：以前宽面板左边留了 204 像素专门写会话名，一句短话也占一大块，正文左边整条是空的。
it('对话栏任何宽度都不留固定宽的空栏：正文从左边排起', () => {
  let seen = 0
  for (const rule of rules) {
    const chat = rule.selectors.filter(selector => boxes.test(selector))
    if (!chat.length) continue
    seen++
    for (const [property, value] of rule.declarations) {
      const where = `${chat.join(', ')} { ${property}: ${value} }`
      if (property === 'grid-template-columns' || property === 'grid-template' || property === 'grid') {
        expect(value, where + '：不要给对话栏分固定像素的栏，会话名写在每段开头那一行').not.toMatch(/\d+px/u)
      }
      if (/^(?:padding|margin)(?:-left|-inline|-inline-start)?$/u.test(property)) {
        const parts = value.split(/\s+/u), left = /-(?:left|start|inline)/u.test(property) ? parts[0]! : parts[3] ?? parts[1] ?? parts[0]!
        expect(parseFloat(left) || 0, where + '：左边只留 20 像素放色块和「你」').toBeLessThanOrEqual(20)
      }
    }
  }
  expect(seen).toBeGreaterThan(8)
})

it('对话、调度中心、事件三块的标题栏一样高，刻度线在同一条线上，行的左右两端和刻度线对齐', () => {
  const value = (selector: string, property: string) => rules.filter(rule => rule.selectors.includes(selector)).flatMap(rule => rule.declarations).filter(([name]) => name === property).at(-1)?.[1]
  expect(value('.flowCard > .cardHead', 'height')).toBe('50px')
  expect(value('.shell[data-monitor] .eventCard > .cardHead', 'height') ?? value('.eventCard > .cardHead', 'height')).toBe('50px')
  // 对话的标题栏里筛选按钮放不下时会折成两行，高度不能写死，由按钮高加上下留白凑成 50。
  const chat = Object.fromEntries(rules.find(rule => rule.selectors.includes('.shell[data-monitor] .conversation .chatHead'))!.declarations)
  expect(chat.margin).toBe('0 20px')
  expect(chat.padding).toBe('12px 0 13px')
  // 宽度按整栏算，不按减去滚动条后的宽度，有没有滚动条都对得齐。
  expect(value('.eventRow', 'width')).toBe('calc(100cqw - 2 * var(--event-pad))')
  expect(value('.shell[data-monitor] .conversation .chatViewport > *', 'width')).toBe('calc(100cqw - 2 * var(--chat-pad))')
})

// 防什么：时间不再浮到右上角留出整列空地，而是紧跟在会话名或「你」后面；正文用满整栏宽度，不封顶。
it('时间紧跟会话名后不浮到右上角，正文用满这一栏不限宽', () => {
  // 解析器按逗号切开选择器，:is(…) 里的也会被切开，拼回去再比。
  const declared = (selector: string) => Object.fromEntries(rules.filter(rule => rule.selectors.join(', ') === selector).flatMap(rule => rule.declarations))
  expect(declared('.shell[data-monitor] .conversation .chatMessage > header').display).toBe('flex')
  expect(declared('.shell[data-monitor] .conversation .chatMessage > header > :is(time, .stuckFlag)').float).toBe('none')
  expect(declared('.shell[data-monitor] .conversation .chatMarkdown')['max-width']).toBeUndefined()
})

// 防什么：名字短的排一行，长的折成两三行，后面几样跟着被挤下去，每段开头高矮不一。
it('会话名再长，每段开头都只占一行：名字截断，后面几样不换行', () => {
  const declared = (selector: string) => Object.fromEntries(rules.filter(rule => rule.selectors.join(', ') === selector).flatMap(rule => rule.declarations))
  expect(declared(".shell[data-monitor] .conversation .chatMessage[data-edge='run'] > header")['flex-wrap']).toBe('nowrap')
  expect(declared('.streamRunningList')['grid-template-columns'], '不写时长名字会把这一栏撑宽').toBe('minmax(0, 1fr)')
  expect(declared('.runTitle > strong, .runName > [data-project]')).toMatchObject({ 'white-space': 'nowrap', 'text-overflow': 'ellipsis' })
  expect(declared('.shell[data-monitor] .conversation .chatMessage > header > .runHead, .runName').display).toBe('contents')
  expect(rules.some(rule => rule.selectors.includes('.runName') && rule.declarations.some(([name, value]) => name === 'display' && value !== 'contents')), '标题里不要再套一层自己换行的盒子').toBe(false)
})

// 防什么：同一条样式抄两遍，以后只改到其中一处。
it('对话定位高亮只写一处', () => {
  expect(rules.filter(rule => rule.selectors.some(selector => selector.endsWith(".chatMessage[data-focus-message='true']"))).length).toBe(1)
})
