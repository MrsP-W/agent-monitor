import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const read = (rel: string) => readFileSync(new URL(`../../src/renderer/workbench/${rel}`, import.meta.url), 'utf8')
const shell = read('WorkbenchShell.module.css')
const dispatch = read('DispatchPage.module.css')
const rooms = read('rooms/Rooms.module.css')
const wave = read('dispatch/DispatchWave.module.css')

function block(sheet: string, header: RegExp): string {
  const match = header.exec(sheet)
  expect(match, `找不到区块 ${header}`).toBeTruthy()
  const start = sheet.indexOf('{', match!.index)
  let depth = 0
  for (let i = start; i < sheet.length; i++) {
    if (sheet[i] === '{') depth++
    else if (sheet[i] === '}') {
      depth--
      if (depth === 0) return sheet.slice(start + 1, i)
    }
  }
  throw new Error(`括号未闭合：${header}`)
}

describe('小窗口与夜间界面样式守卫', () => {
  it('条 1：调度中心窄屏运行行把副标题和右侧按钮彻底分列，放不下时省略副标题', () => {
    const narrow460 = block(shell, /@container\s*\(max-width:\s*460px\)\s*\{\s*\.eventLiveLine\s*\{/u)
    expect(narrow460).toMatch(/\.eventLiveLine\s*\{[^}]*grid-template-columns:\s*8px\s+minmax\(0,\s*1fr\)\s+auto/u)
    expect(narrow460).toMatch(/\.eventLiveLine\s*>\s*\.eventLiveOpen\s*\{[^}]*grid-area:\s*1\s*\/\s*2/u)
    expect(narrow460).toMatch(/\.eventLiveLine\s*>\s*\.eventLiveOpen:last-child\s*\{[^}]*grid-column:\s*2\s*\/\s*-1/u)
    expect(narrow460).toMatch(/\.eventLiveOpen\s*>\s*\.eventLiveStep\s*\{[^}]*text-overflow:\s*ellipsis/u)
    expect(narrow460).toMatch(/\.eventLiveOpen\s*>\s*\.eventLiveAge\s*\{[^}]*text-overflow:\s*ellipsis/u)
    expect(narrow460).toMatch(/\.eventLiveLine\s*>\s*\.explainButton[^}]*grid-area:\s*1\s*\/\s*3/u)
  })

  it('条 2 & 6：对话区顶部「等你处理」折叠条窄了改行，助手名完整显示、问题内容至少一行且「展开」留在框里', () => {
    expect(shell).toMatch(/\.stackFold\s*>\s*\.sourceLabel,\s*\.stackFold\s*>\s*\.stackMore,\s*\.stackFold\s*>\s*\.stackToggle\s*\{[^}]*white-space:\s*nowrap/u)
    const narrowFold = block(shell, /@container\s*\(max-width:\s*460px\)\s*\{\s*\.stuckDeck\s*>\s*\.stackFold\[aria-expanded='false'\]/u)
    expect(narrowFold).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/u)
    expect(narrowFold).toMatch(/\.sourceLabel\s*\{[^}]*grid-area:\s*1\s*\/\s*1/u)
    expect(narrowFold).toMatch(/\.sourceLabel\s*\{[^}]*overflow:\s*visible/u)
    expect(narrowFold).toMatch(/\.stackToggle\s*\{[^}]*grid-area:\s*1\s*\/\s*2/u)
    expect(narrowFold).toMatch(/\.stackConclusion\s*\{[^}]*grid-area:\s*2\s*\/\s*1\s*\/\s*auto\s*\/\s*-1/u)
    expect(narrowFold).toMatch(/\.stackConclusion\s*\{[^}]*text-overflow:\s*ellipsis/u)
    expect(narrowFold).toMatch(/\.stackMore\s*\{[^}]*grid-area:\s*3\s*\/\s*1\s*\/\s*auto\s*\/\s*-1/u)
  })

  it('条 6：事件区弹出菜单相对事件区定位，按事件区剩余高度自己滚动不被裁掉', () => {
    expect(shell).toMatch(/\.shell\[data-monitor\]\s+\.eventCard\s*>\s*\.cardHead\s*\{[^}]*position:\s*static/u)
    expect(shell).toMatch(/\.shell\[data-monitor\]\s+\.eventCard\s+\.attentionMoreList\s*\{[^}]*max-height:\s*min\(240px,\s*calc\(100%\s*-\s*62px\)\)/u)
  })

  it('条 7：近 7 天用量图保持一行 7 根，保留每列最小可读宽度并支持整块横向滚动', () => {
    expect(shell).toMatch(/\.dayBars\s*\{[^}]*grid-template-columns:\s*repeat\(7,\s*minmax\(88px,\s*1fr\)\)[^}]*overflow-x:\s*auto/u)
  })

  it('条 8：调度中心活动图标题栏和底部汇总栏放不下时整组换行，高度随内容算进布局', () => {
    expect(wave).toMatch(/\.activity\s*\{[^}]*height:\s*auto/u)
    expect(wave).toMatch(/\.activity\s+header\s*\{[^}]*flex-wrap:\s*wrap/u)
    expect(wave).not.toMatch(/\.activity\s+header\s*\{[^}]*height:\s*18px/u)
    expect(wave).not.toMatch(/\.activity\s+header\s*\{[^}]*overflow:\s*hidden/u)
    expect(wave).toMatch(/\.foot\s*\{[^}]*flex-wrap:\s*wrap/u)
    expect(wave).not.toMatch(/\.foot\s*\{[^}]*overflow:\s*hidden/u)
  })

  it('条 4：群聊页夜间底色与总览设置一致，输入框与选中项仍用 --bubble 保持层次', () => {
    const nightDispatch = block(dispatch, /:global\(\[data-dsh-workbench\]\[data-theme='night'\]\)\s*\.dispatch\s*\{/u)
    expect(nightDispatch).toContain('--raised: var(--dsh-scope-bg)')
    expect(nightDispatch).toMatch(/--bubble:\s*color-mix\(/u)
    expect(rooms).toMatch(/:global\(\[data-dsh-workbench\]\[data-theme='night'\]\)\s*\.rooms\s+\.row\[aria-current\]\s*\{[^}]*background:\s*var\(--bubble\)/u)
    expect(rooms).toMatch(/\.input\s*\{[^}]*background:\s*var\(--bubble\)/u)
  })

  it('条 9：窄窗口里对话项目名与状态不被压成一两个字，事件保留时间且标题最多两行', () => {
    const chat640 = block(shell, /@container\s*\(max-width:\s*640px\)\s*\{\s*\.runHead,/u)
    expect(chat640).toMatch(/\.runName\s*>\s*\[data-project\]\s*\{[^}]*min-width:\s*min\(100%,\s*5\.5em\)/u)
    expect(chat640).not.toMatch(/\.runName\s*>\s*\[data-project\]\s*\{[^}]*flex:\s*1\s+1\s+0/u)
    const chat380 = block(shell, /@container\s*\(max-width:\s*380px\)\s*\{\s*\.runHead\s*>\s*\.streamRunning/u)
    expect(chat380).not.toMatch(/max-width:\s*40px/u)
    const event460 = block(shell, /@container\s*\(max-width:\s*460px\)\s*\{\s*\.shell\[data-monitor\]\s+\.eventCard\s+\.cardHint/u)
    expect(event460).toMatch(/\.eventSession\s*\{[^}]*-webkit-line-clamp:\s*2/u)
    const event300 = block(shell, /@container\s*\(max-width:\s*300px\)\s*\{/u)
    expect(event300).toContain('.eventTime')
    expect(event300).not.toMatch(/\.eventTime\s*\{[^}]*display:\s*none/u)
  })

  it('条 10：左栏来源行允许换行完整显示，「重置」后缀不拆成两行', () => {
    expect(shell).toMatch(/\.usageResetWord\s*\{[^}]*white-space:\s*nowrap/u)
    expect(shell).toMatch(/\.usageFoot\s+div\[data-usage-source-row\]\s*\{[^}]*flex-wrap:\s*wrap/u)
    expect(shell).toMatch(/\.usageFoot\s+div\[data-usage-source-row\]\s*>\s*\.usageSignal\s*\{[^}]*overflow:\s*visible[^}]*white-space:\s*nowrap/u)
  })

  it('条 12：群聊右栏头像与左栏同为 2×2 叠放，群清单收起按钮支持带角标横向展开', () => {
    expect(rooms).toMatch(/:is\(\.row,\s*\.pHead\)\s*\.faces\s*\{[^}]*grid-template-columns:\s*18px\s+18px/u)
    expect(rooms).not.toMatch(/\.pHead\s*\.faces\s*\{[^}]*repeat\(4/u)
    expect(rooms).toMatch(/\.icon\[data-list\]:has\(em\)/u)
    expect(dispatch).toMatch(/\.dispatch\s+\.back:has\(em\)/u)
  })
})
