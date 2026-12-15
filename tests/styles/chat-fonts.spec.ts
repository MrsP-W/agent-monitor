/** 提问正文沿用回复正文的样式，样式表不单独为提问设置字体。 */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'

it('样式表不再单独给人写的正文定字体：字号、字重、行高、字族都跟回复走', () => {
  const sheets = ['workbench/WorkbenchShell.module.css', 'workbench/Autoloop.module.css', 'theme/workbench-hud.css']
  const fonts = new Set(['font', 'font-size', 'font-weight', 'line-height', 'font-family', 'font-style', 'letter-spacing'])
  for (const file of sheets) for (const rule of parseRules(readFileSync('src/renderer/' + file, 'utf8'))) {
    // 出处行里的「你」字样（.chatWho）是标签，不是正文。
    const human = rule.selectors.filter(selector => /data-role=.user.|data-human/u.test(selector) && !selector.includes('.chatWho'))
    const set = rule.declarations.filter(([property]) => fonts.has(property))
    expect(human.length && set.length ? `${file}: ${human.join(', ')} { ${set.map(pair => pair.join(': ')).join('; ')} }` : '',
      '人写的提问正文不单独定字体：删掉这条声明，让它沿用 .chatMarkdown 的回复正文样式').toBe('')
  }
  const sheet = parseRules(readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8'))
  const keepBreaks = sheet.find(rule => rule.selectors.some(selector => selector.includes('.chatMarkdown[data-human]')) && rule.declarations.some(([property]) => property === 'white-space'))
  expect(keepBreaks?.declarations).toEqual([['white-space', 'pre-line']])
})

const sheetText = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')

it('手打换行只在段落、标题和没有块级子节点的紧凑列表项里保留，隐藏 br 的范围和它一致', () => {
  const scope = /\.conversation \.chatMarkdown\[data-human\] (:is\([^{]*\)):not\(\[data-footnotes\] \*\)( br)? \{ ([^}]*) \}/gu
  const rules = [...sheetText.matchAll(scope)]
  expect(rules.map(rule => [rule[2] ?? '', rule[3]]), '保留换行和隐藏 br 各一条，选择器范围要一字不差').toEqual([['', 'white-space: pre-line;'], [' br', 'display: none;']])
  expect(rules[0]![1]).toBe(rules[1]![1])
  // 松散列表、嵌套列表的列表项里有块级子节点，块之间的换行符不能被当成手打换行。
  expect(rules[0]![1]).toMatch(/li:not\(:has\(> :is\(p, ul, ol, pre, blockquote\b/u)
  expect(rules[0]![1], '列表项不能不加条件地保留换行').not.toMatch(/[ (]li[,)]/u)
  expect(sheetText.match(/\[data-human\][^{]*\{[^}]*white-space/gu)?.length).toBe(1)
})

it('对话段落和卡片展开原文的段落行高出自同一条 .chatMarkdown p 规则', () => {
  const rules = parseRules(sheetText)
  const shared = rules.filter(rule => rule.selectors.includes('.conversation .chatMarkdown p'))
  expect(shared.flatMap(rule => rule.declarations).filter(([property]) => property === 'line-height')).toEqual([['line-height', '1.6']])
  // 后面不许再有更具体的规则单独给 Markdown 段落或卡片原文定行高。
  for (const rule of rules) for (const selector of rule.selectors) {
    if (/\.original\b(?!\[data-command\])|\.chatMarkdown[^,]* p$/u.test(selector) && selector !== '.conversation .chatMarkdown p' && !selector.includes('.originalOptions')) {
      expect(rule.declarations.filter(([property]) => property === 'line-height' || property === 'font'), `${selector} 不单独定行高：沿用 .conversation .chatMarkdown p`).toEqual([])
    }
  }
})
