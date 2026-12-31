import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const sheet = readFileSync(new URL('../../src/renderer/workbench/WorkbenchShell.module.css', import.meta.url), 'utf8')
/** 取出以某个选择器开头的第一条规则的声明。 */
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const found = new RegExp(`^${escaped} \\{([^}]*)\\}`, 'mu').exec(sheet)?.[1]
  expect(found, `找不到 ${selector} 的规则`).toBeTruthy()
  return found!
}

it('设置页铺满标题栏的宽度：封顶居中会让大窗口两边空着、和标题对不齐', () => {
  for (const selector of ['.monitorSettings', '.monitorSettings > p', '.settingsColumns']) {
    expect(rule(selector), `${selector} 不要封顶或居中，宽了靠分栏填`).not.toMatch(/max-width|margin-inline:\s*auto|margin:[^;]*auto/u)
  }
  // 刚打开的窗口（1280 宽，左栏拉宽后内容只剩 889）就要分两栏。
  expect(sheet).toMatch(/@container \(min-width: 800px\) \{ \.settingsColumns \{ columns: 2; \} \}/u)
  expect(sheet).toMatch(/\.settingsColumns \{ columns: 3; \}/u)
  // 没有模型那张卡时分四栏，最后一栏只剩「关于」，下面全空着。
  expect(sheet).toMatch(/\.settingsColumns:has\(> \[data-column='models'\]\) \{ columns: 4; \}/u)
  // 换栏的位置写死：交给浏览器自己配平的话，点开一张长清单，正在点的卡片会跳到另一栏。两栏、三栏、四栏都要有。
  expect(sheet.match(/\.settingsColumns[^{}]*\{ break-before: column; \}/gu)).toHaveLength(4)
})

it('项目用量宽了左右两栏，看的是自己的宽度，不是窗口的', () => {
  expect(rule('.projectBody')).toContain('container-type: inline-size')
  expect(sheet).toMatch(/@container usage-body \(min-width: 860px\) \{\s*\.projectPanes:has\(> :nth-child\(2\)\) \{ grid-template-columns: clamp\(/u)
  expect(sheet.match(/@media \(max-width[^{]*\{[^@]*\.project(?:Row|Bar|Pane)/u), '项目用量的窄版写进 @container').toBeNull()
})

it('点开几十个会话往下滚，右边那份榜停在顶上：跟着滚走的话右半页从上到下全是空的', () => {
  expect(sheet).toMatch(/\.projectPane \+ \.projectPane \{ position: sticky; top: 0; align-self: start; \}/u)
  // 榜比左栏短，竖线画在它身上会断在半截。
  expect(sheet).toMatch(/\.projectPane:not\(:last-child\) \{ border-right:/u)
})

it('会话详情放得下两栏就分两栏，看的是自己的宽度：刚打开时的窗口也不许四块摞成一长条', () => {
  expect(rule('.detailPage')).toContain('container-type: size')
  expect(sheet).toMatch(/@container detail \(min-width: 720px\) \{\s*\.detailGrid \{[^}]*grid-template: auto minmax\(0, 1fr\) \/ minmax\(0, 1\.7fr\) minmax\(260px, 1fr\);/u)
  // 三栏只给改过文件的会话，没有文件时那一栏是空的。
  expect(sheet).toMatch(/@container detail \(min-width: 960px\) \{\s*\.detailGrid\[data-has-files\]\[data-has-talk\] \{ grid-template-columns:/u)
})

it('会话详情分栏以后对话那一栏自己能滚：滚不动的话，长对话只看得到第一屏', () => {
  // 对话那一栏自己也是量宽度的框。整页的框不起名字，里面这条就按对话栏的宽度算，永远不生效。
  expect(rule('.detailPage')).toContain('container-name: detail')
  const wide = /@container detail \(min-width: 720px\) \{([\s\S]*?)\n\}/u.exec(sheet)?.[1]
  expect(wide).toMatch(/\.detailTalk \.chatViewport \{[^}]*min-height: 0; overflow-y: auto;/u)
  // 没写名字的分栏规则一段一段看，里面不许出现会话详情的样式。
  for (const at of sheet.matchAll(/@container \(/gu)) {
    let depth = 0, end = sheet.indexOf('{', at.index)
    do { depth += sheet[end] === '{' ? 1 : sheet[end] === '}' ? -1 : 0; end++ } while (depth > 0)
    expect(sheet.slice(at.index, end), '会话详情的分栏写成 @container detail (…)，别漏了名字').not.toMatch(/\.detail(?:Talk|Grid|Side|Card|Trace|Preview)\b/u)
  }
})

it('会话详情的表格按本栏宽度换排法：窄时时间和文件名占第一行、长文件名折行写全、内容占第二行', () => {
  // 查宽度的框挂在 .ioTableWrap 上，不能直接挂在会换列数的 .detailGrid 格子（.detailSide）上。
  expect(rule('.detailSide')).not.toContain('container-type')
  expect(rule('.detailPage .ioTableWrap')).toMatch(/container-type: inline-size;\s*container-name: detail-table;/u)
  const narrow = /@container detail-table \(max-width: \d+px\) \{([\s\S]*?)\n\}/u.exec(sheet)?.[1]
  expect(narrow, '缺少 @container detail-table 窄版规则').toBeTruthy()
  expect(narrow, '查自己宽度的 @container 不能改自己').not.toContain('.ioTableWrap')
  expect(narrow, '表头只能看不见，不能去掉：读屏软件要靠它念每一列是什么').not.toMatch(/thead \{[^}]*display: none/u)
  expect(narrow).toMatch(/\.detailPage \.ioTable tbody tr \{[^}]*display: grid;\s*grid-template-columns: auto minmax\(0, 1fr\);/u)
  expect(narrow).toMatch(/\.detailPage \.ioTable td:first-child:not\(\[colspan\]\) \{[^}]*grid-column: 1;\s*grid-row: 1;/u)
  expect(narrow).toMatch(/\.detailPage \.ioTable td:nth-child\(2\) \{[^}]*grid-column: 2;\s*grid-row: 1;[^}]*white-space: normal;/u)
  expect(narrow).toMatch(/\.detailPage \.ioTable \.ioFileButton \{[^}]*max-width: 100%;\s*white-space: normal;[^}]*overflow-wrap: anywhere;/u)
  expect(narrow).toMatch(/\.detailPage \.ioTable td:last-child:not\(\[colspan\]\) \{[^}]*grid-column: 1 \/ -1;\s*grid-row: 2;[^}]*white-space: normal;/u)
})

it('设置里一行放不下时换行的是说明文字，按钮不许被压出卡片右边', () => {
  expect(rule('.settingActions')).toContain('flex: none')
  expect(rule('.settingsButton')).toContain('flex: none')
})

it('带分隔线的整行不限宽：限了宽，线画不到卡片右边', () => {
  for (const file of ['MonitorSettings.tsx', 'MonitorBackups.tsx', 'ModelSettings.tsx']) {
    const source = readFileSync(new URL(`../../src/renderer/workbench/${file}`, import.meta.url), 'utf8')
    expect(source, `${file}：说明文字放进行里的 <small>，不要把 settingsNote 加在 settingRow 上`).not.toMatch(/css\.settingRow\}[^`\n<]*css\.settingsNote|css\.settingsNote\}[^`\n<]*css\.settingRow/u)
  }
})

it('每天的柱子先扣掉数字占的高度再按比例长：不扣的话最高的几天会被压成一样高', () => {
  expect(rule('.dayBar')).toMatch(/height:\s*calc\(\(100% - 20px\) \* var\(--day-part\)\)/u)
})

it('左栏额度条上「到重置还剩多少」的竖线两边留底色，不和刻度混在一起', () => {
  expect(rule('.usageGauge b')).toMatch(/box-shadow:\s*0 0 0 2px var\(--dsh-scope-bg\)/u)
})

it('带开关的一行，开关和标题平齐，说明再长也不往下掉', () => {
  expect(sheet).toMatch(/^\.settingRow:has\(\.settingSwitch\) \{[^}]*align-items: flex-start/mu)
})

it('项目用量的框收到内容高；会话名和数字之间由长条填满，不留空沟', () => {
  expect(rule('.projectUsage')).toContain('flex: 0 1 auto')
  expect(rule('.projectList')).toMatch(/fit-content\(45%\) minmax\(60px, 1fr\)/u)
  // 右边够宽就一行放两条、三条；会话少的时候仍是一行一条，不然右边空着大半。
  expect(sheet.match(/\.projectList:has\(> :nth-child\(6\)\) \{ grid-template-columns: repeat\([23], fit-content/gu)).toHaveLength(2)
  // 名字在左、数字在右，会话名不许只剩一行加省略号。
  expect(rule('.projectSessionTitle')).toContain('-webkit-line-clamp: 2')
})

it('项目用量一直给滚动条留着位置：不留的话滚动条出来、消失会让榜的列数和条数来回变，整页一直抖', () => {
  expect(rule('.projectUsage')).toContain('scrollbar-gutter: stable')
})

it('设置里的输入框最宽 360，恢复备份、每类活用的模型这些清单各列上下对齐', () => {
  expect(rule('.settingsInput')).toContain('max-width: 360px')
  expect(readFileSync(new URL('../../src/renderer/workbench/ModelSettings.module.css', import.meta.url), 'utf8')).toMatch(/\.editor input, \.editor select, \.editor textarea \{[^}]*max-width: 360px/u)
  for (const row of ['.settingsFacts li', '.backupList > .settingRow', '.settingsCompactList > .settingRow']) expect(rule(row), `${row} 要接着外层的列排`).toContain('grid-template-columns: subgrid')
})

it('近 7 天柱子下方的方块与数字至少隔 4px，窄窗口仍保持一行 7 根不折行', () => {
  const narrowParts = /@container usage-body \(max-width: 1240px\) \{([\s\S]*?)\n\}/u.exec(sheet)?.[1]
  const gap = Number(/\.dayParts \{[^}]*column-gap:\s*(\d+)px/u.exec(narrowParts ?? '')?.[1])
  expect(gap).toBeGreaterThanOrEqual(4)
  expect(rule('.projectTokens')).toContain('white-space: nowrap')
  expect(rule('.projectTokens')).toContain('text-align: end')
  expect(rule('.dayBars')).toContain('repeat(7, minmax(88px, 1fr))')
  expect(rule('.dayBars')).toContain('overflow-x: auto')
  const narrow660 = /@container usage-body \(max-width: 660px\) \{([\s\S]*?)\n\}/u.exec(sheet)?.[1] ?? ''
  expect(narrow660).toContain('repeat(7, minmax(88px, 1fr))')
  expect(narrow660).not.toContain('auto-fill')
})

it('已允许解读项目、额外目录和恢复备份清单铺满整栏，右侧按钮统一靠右且与文字留够缝隙', () => {
  expect(rule('.settingsCompactList')).toContain('grid-template-columns: minmax(0, 1fr) max-content')
  expect(rule('.backupList')).toContain('grid-template-columns: max-content minmax(0, 1fr) max-content')
  const listGap = Number(/column-gap:\s*(\d+)px/u.exec(rule('.backupList'))?.[1])
  const rowGap = Number(/column-gap:\s*(\d+)px/u.exec(rule('.backupList > .settingRow'))?.[1])
  expect(listGap).toBeGreaterThanOrEqual(12)
  expect(rowGap).toBe(listGap)
})

it('左栏点数行行高与其他附注行一致，红底预警左右留白且日夜对比度至少 4.5:1', () => {
  expect(sheet).toMatch(/\.usageQuota\[data-credits\], \.usageQuota\[data-credits\] \.usageQuotaValue \{[^}]*line-height: 16px/u)
  const danger = rule(".usageQuota[data-level='danger'] .usageQuotaValue")
  expect(danger).toContain('padding-inline: 4px')
  expect(danger).toContain('margin-right: -4px')
  expect(danger).toContain('text-align: right')
  // 读数过期时整张卡变淡，红底那一格不跟着变淡，不然夜间看不清。
  expect(sheet).toMatch(/\.usageCard\[data-stale\] > :not\(\.usageQuota\[data-level='danger'\]\), \.usageCard\[data-stale\] > \.usageQuota\[data-level='danger'\] > :not\(\.usageQuotaValue\) \{ opacity/u)
  expect(sheet).toMatch(/\.usageMini\[data-stale\] b, \.usageMini\[data-stale\]:not\(\[data-level='danger'\]\) span \{ opacity/u)
  const cardPadRight = Number(/padding:\s*\d+px\s+(\d+)px/u.exec(rule('.usageCard'))?.[1])
  expect(cardPadRight).toBeGreaterThanOrEqual(4)

  const hud = readFileSync(new URL('../../src/renderer/theme/workbench-hud.css', import.meta.url), 'utf8')
  const rgb = (block: string, name: string) => {
    const found = new RegExp(`${name}:\\s*rgb\\((\\d+),\\s*(\\d+),\\s*(\\d+)\\)`, 'u').exec(block)
    expect(found, `找不到 ${name}`).toBeTruthy()
    return found!.slice(1).map(Number) as [number, number, number]
  }
  const luminance = ([r, g, b]: [number, number, number]) => {
    const linear = (channel: number) => {
      const value = channel / 255
      return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
  }
  const contrast = (a: [number, number, number], b: [number, number, number]) => {
    const la = luminance(a), lb = luminance(b)
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
  }
  const cut = hud.lastIndexOf("[data-dsh-workbench][data-monitor][data-theme='night']")
  expect(cut).toBeGreaterThan(0)
  const dayBlock = hud.slice(0, cut), nightBlock = hud.slice(cut)
  expect(contrast(rgb(dayBlock, '--dsh-scope-err'), rgb(dayBlock, '--dsh-scope-bg'))).toBeGreaterThanOrEqual(4.5)
  expect(contrast(rgb(nightBlock, '--dsh-scope-err'), rgb(nightBlock, '--dsh-scope-bg'))).toBeGreaterThanOrEqual(4.5)
})

it('项目用量会话名折行不留孤字，下面元信息折行时圆点跟在前一段后面', () => {
  expect(rule('.projectSessionTitle')).toContain('text-wrap: pretty')
  expect(rule('.projectSession > .sourceLabel > span::before')).toContain('content: none')
  expect(rule('.projectSession > .sourceLabel > :not(:last-child)::after')).toContain("content: ' ·' / ''")
})
