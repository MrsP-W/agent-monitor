import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const read = (path: string) => readFileSync(new URL(`../../src/renderer/workbench/${path}`, import.meta.url), 'utf8')
/** 取出以某个选择器开头的第一条规则的声明。 */
function rule(sheet: string, selector: string): string {
  const found = new RegExp(`^${selector.replace('.', '\\.')} \\{([^}]*)\\}`, 'mu').exec(sheet)?.[1]
  expect(found, `找不到 ${selector} 的规则`).toBeTruthy()
  return found!
}

it('调度中心的高度一路靠纵向弹性布局撑开：窄窗口里卡片高度不定，用百分比会塌成 0', () => {
  const shell = read('WorkbenchShell.module.css'), wave = rule(read('dispatch/DispatchWave.module.css'), '.wave')
  // 波形面板是 container-type: size，自身内容高度算 0，只能靠外层分给它高度。
  expect(wave).toContain('container-type: size')
  expect(wave, '.wave 不要写 height: 100%，改用 flex: 1 1 0 让外层的弹性布局分高度').not.toMatch(/(?<![-\w])height:\s*100%/u)
  expect(wave).toContain('flex: 1 1 0')
  for (const selector of ['.opsPreview', '.opsFrame', '.opsOverlay']) {
    const text = rule(shell, selector)
    expect(text, `${selector} 要是纵向弹性容器，里面的波形面板才有高度`).toMatch(/display:\s*flex;\s*flex-direction:\s*column/u)
    expect(text, `${selector} 不要写 height: 100%`).not.toMatch(/(?<![-\w])height:\s*100%/u)
  }
  // 窄窗口给波形和数据格留了最小高度。
  expect(shell).toMatch(/@media \(max-width: 760px\) \{[^\n]*\.opsPreview \{ min-height: 3\d\dpx; \}/u)
})

it('近 30 分钟没有步骤时，步数图放大查看也只占一行', () => {
  const sheet = read('dispatch/DispatchWave.module.css')
  expect(sheet).toMatch(/^\.activity\[data-empty\] \{ height: auto;/mu)
  expect(sheet, '放大时定死的高度要排除 [data-empty]，不然空图照样占一大块').not.toMatch(/\[data-detailed\] \.activity(?!:not\(\[data-empty\]\))[^{]*\{[^}]*height/u)
})
