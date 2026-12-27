/** 项目成立委员会各页的排版守卫：防止宽屏空洞、未交意见拉空线、窄窗挤扁输入框等毛病退回。 */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const css = readFileSync(new URL('../../src/renderer/workbench/DispatchCommittee.module.css', import.meta.url), 'utf8')
const tsx = readFileSync(new URL('../../src/renderer/workbench/DispatchCommittee.tsx', import.meta.url), 'utf8')
const page = readFileSync(new URL('../../src/renderer/workbench/DispatchPage.module.css', import.meta.url), 'utf8')

/** 取出以某个选择器开头的第一条顶层规则声明。 */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const found = new RegExp(`^${escaped} \\{([^}]*)\\}`, 'mu').exec(css)?.[1]
  expect(found, `找不到 ${selector} 的规则`).toBeTruthy()
  return found!
}

it('委员意见表头状态紧跟在名字后面，没交回的只占一行并排且不画空线', () => {
  const nameSlot = rule(':is(.views, .opinions) header > span:nth-child(2)')
  expect(nameSlot, '名字列不要设 flex: 1，不然状态会被顶到最右边拉出大空档').toMatch(/flex:\s*0 1 auto/u)
  expect(rule('.pendingRow')).toMatch(/display:\s*flex;\s*flex-wrap:\s*wrap/u)
  expect(rule('.pendingRow header')).toMatch(/border-bottom:\s*0/u)
  expect(css).toMatch(/@container \(min-width: 560px\) \{\s*\.pendingRow\[data-n='3'\] \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/u)
  // 三家并排放不下时，状态一起放到名字下面，不能一家在旁边、两家在下面；1920 宽放得下时排在名字右边。
  // 只在三列并排的那段宽度里这样：再窄是一家一行，状态又回到名字旁边。写着几点恢复的一行放不下，要能折行。
  expect(css).toMatch(/@container \(min-width: 560px\) and \(max-width: 640px\) \{ \.pendingRow\[data-n='3'\] header em \{ flex-basis: 100%; padding-left: 42px; white-space: normal; \}/u)
  expect(rule('.views header em')).toMatch(/white-space:\s*nowrap/u)
  // 没交回的委员统一收进 pendingRow，不再渲染占位空线。
  expect(tsx).toContain('own.pendingRow')
  expect(tsx).not.toMatch(/function Blank\b/u)
})

it('意见的六个小块拆成费用岗位横条加两列紧排，不互相拉高留空', () => {
  expect(rule('.viewMeta')).toMatch(/display:\s*flex;\s*flex-wrap:\s*wrap/u)
  expect(rule('.viewCol')).toMatch(/display:\s*grid;[^}]*align-content:\s*start/u)
  expect(css).toMatch(/@container \(min-width: 500px\) \{\s*\.viewGrid \{ grid-template-columns: fit-content\(48%\) minmax\(0, 1fr\)/u)
})

it('立项书、批准前确认、创建页：宽侧栏显式分两列并对齐意见卡片顶部，创建步骤一行放得下', () => {
  expect(tsx.match(/<Desk wide side=\{<WideSide\b/gu), '确认和创建页右边都是宽侧栏组件').toHaveLength(2)
  expect(tsx, '各家意见直接铺开，不要包进折叠控件').not.toMatch(/<details\b/u)
  expect(css).toMatch(/\.pair:has\(> :nth-child\(2\)\) \{ grid-template-columns: fit-content\(56%\) minmax\(0, 1fr\)/u)
  expect(css).toMatch(/\.summarySplit \{ grid-template-columns: fit-content\(48%\) minmax\(0, 1fr\)/u)
  expect(css).toMatch(/\.scope \{ grid-template-columns: fit-content\(52%\) minmax\(0, 1fr\)/u)
  expect(css, '确认和创建页后面两段各占一列，不用自动均分').toMatch(/@container \(min-width: 800px\) \{ \.rest \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \} \}/u)
  expect(css).not.toMatch(/[{;] ?columns: /u)
  expect(css, '宽侧栏不用 columns 自动均分，免得第三栏顶上的意见卡高出一截').not.toMatch(/\.desk\[data-wide\] > \.side > div \{ columns: 2/u)
  expect(css).toMatch(/\.desk\[data-wide\] \.sideCols:has\(> :nth-child\(2\)\) \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); column-gap: 28px; \}/u)
  expect(css, '第三栏最上面是续接意见卡时让出 25px 标题高，和中间栏第一张意见卡齐平').toMatch(/\.desk\[data-wide\] \.opinions\[data-continued\]:first-child \{ padding-top: 25px; \}/u)
  expect(rule('.side'), '.side 不能设 container-type: inline-size，否则跨断点时子块可能塌成 0 宽').not.toMatch(/container-type/u)
})

// 防什么：窗口从小拉大，立项书左边整片空白。量宽度的框直接摆在会换列数的两栏上，浏览器会漏排它里面的字，重新打开才好。
it('立项正文按自己的宽度排：量宽度的是正文里面那一层，不是摆在两栏上的那一层', () => {
  expect(rule('.flow')).toContain('container-type: inline-size')
  for (const [, selector] of css.replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/([^{}]+)\{[^{}]*container-type/gu)) expect(selector!.trim(), '量宽度就写在 .flow 上').toBe('.flow')
  const bodies = tsx.match(/className=\{own\.desk\}[^\n]*?className=\{own\.body\}[^>]*><div className=\{own\.(\w+)\}/gu)
  expect(bodies, '摆在两栏上的每个正文里面都要套一层 own.flow').toHaveLength(tsx.match(/className=\{own\.desk\}/gu)!.length)
  for (const body of bodies!) expect(body).toMatch(/own\.flow\}$/u)
})

it('短段落加 text-wrap: pretty，等额度时间轴横线在最后一个点收住', () => {
  for (const selector of ['.option > span', '.dim', '.line p', '.scope dd', '.bots li > div > p']) {
    expect(rule(selector), `${selector} 应避免末行孤字`).toContain('text-wrap: pretty')
  }
  expect(rule('.line'), '时间轴横线不画在整条容器上，避免越过最后一个点继续往右拖').not.toMatch(/border-top/u)
  expect(rule('.line li:not(:last-child)::after')).toContain('border-left: 1px solid var(--s-ink)')
  expect(css).toMatch(/\.line li:not\(:last-child\)::after \{ top: 4px; right: -36px; bottom: auto; left: 9px; border-top: 1px solid var\(--s-ink\); border-left: 0; \}/u)
})

it('标题旁状态标签实底和虚线框统一高度与内边距', () => {
  const tag = rule('.head > [data-s]')
  expect(tag).toMatch(/height:\s*20px/u)
  expect(tag).toMatch(/padding:\s*0 7px/u)
})

it('几个阶段上下看左右都对齐：日期和标签同一列，名称和正文另一列', () => {
  expect(rule('.steps :is(.stepHead, .see, .criteria)')).toMatch(/grid-template-columns: 60px minmax\(0, 1fr\)/u)
  expect(tsx).toMatch(/className=\{own\.stepHead\}><time>/u)
})

it('内容少的几步，框收到内容高，大窗口里不剩一大块白的', () => {
  expect(page).toMatch(/^\.chat:is\(\[data-committee\], \[data-fit\]\) \{ align-self: start; max-height: 100%; \}/mu)
})

it('输入框和下拉框最宽 360，底部补充条在窄窗口下不拉宽按钮也不挤扁输入框', () => {
  for (const selector of ['.foot .say', '.body .input', '.picks > .input', '.botPick select']) {
    expect(rule(selector), `${selector} 最宽不能超过 360px`).toMatch(/max-width:\s*360px/u)
  }
  expect(rule('.note')).toMatch(/display:\s*flex/u)
  expect(rule('.note > .say')).toMatch(/flex:\s*1 1 200px/u)
  expect(rule('.note > button')).toMatch(/flex:\s*none/u)
})

it('查资料的问题框跟着字数长高、不超出正文宽度；长资料收着时有高度上限，放得下就不淡出', () => {
  const query = rule('.body .query')
  expect(query).toMatch(/field-sizing:\s*content/u)
  expect(query).toMatch(/max-width:\s*48em/u)
  expect(rule('.report[data-fold]')).toMatch(/max-height:[^;]+;\s*overflow:\s*hidden/u)
  expect(rule('.report[data-cut]')).toMatch(/mask-image/u)
  expect(rule('.report[data-fold]')).not.toMatch(/mask-image/u)
})
