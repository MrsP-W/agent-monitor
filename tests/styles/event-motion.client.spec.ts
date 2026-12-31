import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'

/** 一条规则里各段动画从开始到停下的总时长（毫秒）；时长写成变量的算不出，记为 undefined。 */
function animationRuns(declarations: [string, string][]): (number | undefined)[] {
  const ms = (token: string) => parseFloat(token) * (token.endsWith('ms') ? 1 : 1000)
  const total = (times: string[], count: string | undefined, unknown: boolean) => unknown || !times.length ? undefined : ms(times[0]!) * Number(count ?? 1) + ms(times[1] ?? '0s')
  const runs: (number | undefined)[] = []
  for (const [property, value] of declarations) {
    if (property !== 'animation' || value.startsWith('none')) continue
    for (const part of value.split(/,(?![^(]*\))/u)) {
      const tokens = part.replace(/\([^)]*\)/gu, '()').trim().split(/\s+/u)
      runs.push(total(tokens.filter(token => /^[\d.]+m?s$/u.test(token)), tokens.find(token => /^[\d.]+$/u.test(token)), part.includes('var(')))
    }
  }
  const long = (name: string) => declarations.find(([property]) => property === 'animation-' + name)?.[1]
  const duration = long('duration')
  if (duration) runs.push(total([duration, long('delay') ?? '0s'], long('iteration-count'), [duration, long('delay'), long('iteration-count')].some(value => value?.includes('var('))))
  return runs
}

it('渲染层的样式里没有无限动画：每段动画播完即停，总时长不超过 4 秒，后台一律暂停', async () => {
  const { packageStylesheets, parseRules } = await import('./stylesheet-scan.ts')
  const sheets = packageStylesheets().map(path => readFileSync(path, 'utf8')).join('\n')
  let finite = 0
  // 调度中心的波形画在画布上，不用样式动画；它的停帧规则由 tests/renderer/dispatch-wave.client.spec.tsx 守着。
  for (const [text, root] of [[sheets, "html[data-foreground='false']"]] as const) {
    const rules = parseRules(text)
    const paused = rules.filter(rule => rule.declarations.some(([k, v]) => k === 'animation-play-state' && /^paused\s*!important$/u.test(v))).flatMap(rule => rule.selectors)
    for (const pseudo of ['', '::before', '::after']) expect(paused, '动画暂停规则须覆盖全部元素' + pseudo).toContain(root + ' *' + pseudo)
    for (const rule of rules) {
      const where = rule.selectors.join(', ')
      for (const [property, value] of rule.declarations) {
        if (property.startsWith('animation')) expect(value, where + ' 不能用无限动画：改成状态出现时播 1～2 次，停在常亮样式').not.toMatch(/\binfinite\b/iu)
      }
      for (const run of animationRuns(rule.declarations)) {
        if (run === undefined) continue
        finite++
        expect(run, where + ' 的动画从开始到停下不能超过 4 秒').toBeLessThanOrEqual(4000)
      }
    }
  }
  expect(finite).toBeGreaterThan(0)
})

it('桌面浮标只有在干活的图标会一直呼吸，只动缩放和透明度；信封飞完即收', () => {
  const page = readFileSync('src/float/float.html', 'utf8'), script = readFileSync('src/float/float.ts', 'utf8')
  const css = page.slice(page.indexOf('<style>') + 7, page.indexOf('</style>'))
  // 呼吸是用户定的：有活时一直动，活交回就停。
  expect([...css.matchAll(/^(.+?) \{ animation: (\w+) ([\d.]+)s steps\((\d+)\) infinite; \}$/gmu)].map(match => match.slice(1, 3))).toEqual([['.item.busy .tile', 'breathe'], ['.item.busy .tile i::before', 'glow']])
  // 一直动的要省：分格走，每秒不超过 30 格，不跟着屏幕刷新率（有的屏每秒 240 次）走。
  for (const [, name, seconds, steps] of css.matchAll(/animation: (\w+) ([\d.]+)s steps\((\d+)\) infinite/gu)) {
    const frames = css.match(new RegExp('@keyframes ' + name + ' \\{(.+)\\}$', 'mu'))![1]!, stops = frames.match(/[\d.]+%/gu)!.length
    expect(Number(steps) * (stops - 1) / Number(seconds), name).toBeLessThanOrEqual(30)
  }
  expect([...(css + script).matchAll(/\binfinite\b/gu)]).toHaveLength(2)
  expect([...css.matchAll(/@keyframes \w+ \{(.+)\}$/gmu)].map(match => [...new Set(match[1]!.match(/(?<=\{ )\w+(?=:)/gu))])).toEqual([['transform'], ['opacity']])
  expect([...css.matchAll(/@keyframes/gu)]).toHaveLength(2)
  // 用户看过、定下的呼吸：2.8 秒一次，胀到 1.1 倍，图案淡到 0.35。
  expect([...css.matchAll(/ (\w+) ([\d.]+)s steps/gu)].map(match => match[2])).toEqual(['2.8', '2.8'])
  expect(css).toMatch(/50% \{ transform: scale\(1\.1\); \}/u)
  expect(css).toMatch(/50% \{ opacity: \.35; \}/u)
  expect(css).toContain('@media (prefers-reduced-motion: reduce) { .item.busy .tile, .item.busy .tile i::before { animation: none; } b, .item { transition: none; } }')
  expect(script).not.toMatch(/\bInfinity\b|iterations|requestAnimationFrame/u)
  expect([...script.matchAll(/\.animate\(/gu)].length, '浮标的动画都从 play 播').toBe(1)
})

it('逐项限制渲染层的帧入口，已有入口只许减少；任何文件都不许出现无限动画', async () => {
  const { packageFiles } = await import('./stylesheet-scan.ts')
  const shell = 'workbench/WorkbenchShell'
  // 调度中心唯一的出帧入口：帧率上限是 loop.ts 的 FRAME_MS，失焦、隐藏、静止时不排帧，见 tests/renderer/dispatch-wave.client.spec.tsx。
  const wave = 'workbench/dispatch/loop.ts'
  const allowed = [
    // 除样式过渡以外的动画只有这一个出口，播完即停；窗口在后面时不播。
    'motion.ts .animate(',
    shell + '.tsx typeof window.requestAnimationFrame',
    shell + '.tsx requestAnimationFrame(step)', shell + '.tsx requestAnimationFrame(step)',
    wave + ' requestAnimationFrame(frame)',
  ]
  const check = (entry: string) => {
    const index = allowed.indexOf(entry)
    expect(index, '新增动效入口 ' + entry + '：请改为按需绘制，并验证失焦、隐藏和静止时停帧。').toBeGreaterThanOrEqual(0)
    allowed.splice(index, 1)
  }
  for (const file of packageFiles(name => /\.(?:[cm]?[jt]sx?|css|html|svg)$/u.test(name))) {
    const path = file.split('/src/renderer/')[1]!
    const source = readFileSync(file, 'utf8')
    for (const match of source.matchAll(/typeof window\.requestAnimationFrame|\brequestAnimationFrame\b(?:\s*(?:\?\.)?\(\s*(\w*))?|\.animate\s*\(|<animate(?:Transform|Motion)?\b/gu)) {
      check(path + ' ' + (match[1] === undefined ? match[0] : 'requestAnimationFrame(' + match[1] + ')'))
    }
    expect([...source.matchAll(/\binfinite\b/giu)].length, path + ' 含有无限动画，请改为有限次数或由事件触发。').toBe(0)
  }
  expect(allowed, '已删除的入口也请从欠账清单移除，以免再次引入。').toEqual([])
})

it('事件标题栏变窄时先让出统计，标题不折行，「需要关注」的数字不被切', () => {
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  const of = (name: string) => Object.fromEntries(parseRules(sheet)
    .filter(rule => rule.selectors.includes('.shell[data-monitor] .eventCard ' + name)).flatMap(rule => rule.declarations))
  const tabs = Object.fromEntries(parseRules(sheet).filter(rule => rule.selectors.includes('.sideTabs')).flatMap(rule => rule.declarations))
  expect(tabs, '「进度」「事件」两个按钮不能被旁边的统计挤窄').toMatchObject({ flex: 'none' })
  expect(sheet).toMatch(/\.sideTabs button \{[^}]*white-space: nowrap/u)
  expect(of('.cardHeading'), '标题要写 flex: none 和 white-space: nowrap，否则窗口 780 宽时「事件」两个字会竖着排').toMatchObject({ flex: 'none', 'white-space': 'nowrap' })
  expect(of('.cardHint'), '旁边的统计要能收缩、截短，地方先留给标题和关注数').toMatchObject({ 'min-width': '0', overflow: 'hidden' })
  expect(sheet, '卡片窄到 460 以内要藏掉统计，否则关注数会被切掉').toMatch(/@container \(max-width: 460px\) \{[^@]*\.eventCard \.cardHint \{ display: none; \}/u)
})

it('事件行里的「看原命令」不盖住步骤文字、不靠悬停出现，再窄也要能点到', () => {
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  const blocks = (pattern: RegExp) => [...sheet.matchAll(pattern)].map(match => match[1]).join('\n')
  // 悬停规则里不再把按钮叠到步骤文字开头，也不平时透明隐藏。
  for (const match of sheet.matchAll(/@media \(hover: hover\) \{([\s\S]*?)\n\}/gu)) {
    expect(match[1], '不要在 hover 里盖住步骤文字或切透明度').not.toContain('.eventCommand')
  }
  // 平时按钮自己占一列，跟在步骤文字后面；步骤文字那一列能收窄，放不下时截短的是文字。
  expect(sheet).toMatch(/^\.eventRow > \.eventCommand > \.stuckLink \{[^}]*grid-area: 1 \/ command;/mu)
  expect(sheet).toMatch(/^\.eventRow \{[^}]*\[description\] minmax\(0, max-content\) \[command\] auto/mu)
  const narrow = blocks(/@container \(max-width: 460px\) \{([\s\S]*?)\n\}/gu)
  expect(narrow, '窄栏里「看原命令」接在步骤文字下面另起一行，不挤占也不跳动').toMatch(/\.eventRow > \.eventCommand > \.stuckLink,\s*\.eventRow\[data-lead\] > \.eventCommand > \.stuckLink \{[^}]*grid-area: auto \/ description \/ auto \/ -1;/u)
  const tiny = blocks(/@container \(max-width: 300px\) \{([\s\S]*?)\n\}/gu)
  expect(tiny, '缺少 @container (max-width: 300px) 规则').toContain('.eventTime')
  expect(tiny, '宽度不到 300 也要保留「看原命令」按钮').not.toContain('.stuckLink')
})
