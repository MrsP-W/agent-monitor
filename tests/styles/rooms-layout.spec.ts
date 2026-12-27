import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(`../../src/renderer/workbench/${path}`, import.meta.url), 'utf8')
const sheet = read('rooms/Rooms.module.css')

it('群聊页按自己的宽度分栏，不看整个窗口：左边导航收放时才不会挤到一起', () => {
  expect(sheet).toContain('.rooms { container: rooms / inline-size; }')
  expect(sheet, '改用 @container rooms (…)').not.toMatch(/@media[^{]*width/u)
})

it('放不下时右栏先收成抽屉，再收群清单；收起来的都有按钮能打开', () => {
  const narrow = (width: number) => sheet.split(`@container rooms (max-width: ${width}px) {`)[1]!.split('\n}')[0]!
  expect(narrow(1099)).toMatch(/\.panel \{ position: absolute;[^}]*visibility: hidden/u)
  expect(narrow(1099)).toMatch(/\[data-panel\][^{]*\{ display: grid; \}/u)
  expect(narrow(699)).toMatch(/\.list \{ position: absolute;[^}]*visibility: hidden/u)
  expect(narrow(699)).toContain('.icon[data-list] { display: grid; }')
})

it('立项委员会放在网格里：放进竖排弹性盒，宽度会算成 0，整页空白', () => {
  expect(/^\.council \{([^}]*)\}/mu.exec(sheet)?.[1]).toMatch(/display: grid; grid-template: minmax\(0, 1fr\) \/ minmax\(0, 1fr\)/u)
  expect(sheet).toContain('.council > [data-committee] { align-self: stretch; }')
})

it('话少时贴着输入框，等你的那块再长也不把输入框挤出去', () => {
  expect(/^\.column \{([^}]*)\}/mu.exec(sheet)?.[1]).toMatch(/align-content: end;.*min-height: 100%/u)
  expect(/^\.dock \{([^}]*)\}/mu.exec(sheet)?.[1]).toMatch(/max-height: \d+%/u)
  expect(/^\.say \{([^}]*)\}/mu.exec(sheet)?.[1]).toContain('flex: none')
  expect(sheet.match(/^.*\.say > textarea \{.*$/gmu)?.join(), '按聊天栏的高度用 cqh 分，不按窗口').not.toMatch(/\dvh/u)
  expect(sheet).toContain('.chat { container: chat / size; }')
  expect(/^\.flowBox \{([^}]*)\}/mu.exec(sheet)?.[1]).toContain('min-height: max(40px, 12cqh)')
})

it('没有群时不给右栏留位置；内容比框长的地方底边淡出，看得出还能往下翻', () => {
  expect(sheet).toContain('.page:is([data-council], [data-none]) { grid-template-columns: var(--list, 230px) minmax(0, 1fr); }')
  for (const name of ['.rows', '.pList, .detail', '.formBody']) expect(sheet).toContain(`${name} { composes: moreBelow from '../MoreBelow.module.css';`)
})

it('群聊正文和提问框共用排版，宽表和代码块只在自己内部滚动', () => {
  expect(sheet).toMatch(/\.words \[data-markdown-variant\], \.dockBody \{ font-size: 15px; line-height: 26px;/u)
  expect(sheet).toMatch(/\.words [^{]+:is\(p, ul, ol, blockquote\) \{ max-width: 52em; margin: 10px 0;/u)
  expect(sheet).toMatch(/\.words [^{]+div:has\(> table\) \{[^}]*overflow-x: auto/u)
  expect(sheet).toMatch(/\.words [^{]+pre \{[^}]*overflow-x: auto/u)
  expect(sheet).toContain('.words [data-short] { white-space: nowrap; }')
  expect(sheet).toMatch(/\.progress \{[^}]*color: var\(--muted\); font-size: 13px;/u)
})

it('回到最新在右下角，出现时正文为它留出位置', () => {
  expect(sheet).toContain('.latest { position: absolute; right: 14px; bottom: 10px; }')
  expect(sheet).toContain('.flow:has(+ .latest) { margin-bottom: 46px; }')
  expect(sheet).toMatch(/\.column \{[^}]*gap: 26px;/u)
  expect(sheet).toMatch(/\.turn \{[^}]*gap: 4px 12px;/u)
})
