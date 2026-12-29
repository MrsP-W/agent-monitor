import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { parseRules } from './stylesheet-scan.ts'

it('switches off every event animation under prefers-reduced-motion', () => {
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')
  const animated = parseRules(sheet).filter(rule => rule.selectors.some(selector => /\.event[A-Z]/u.test(selector))
    && rule.declarations.some(([property, value]) => property.startsWith('animation') && !value.startsWith('none')))
  expect(animated.length).toBeGreaterThan(0)
  // Every animated event selector sits inside the card, so one card-wide reset covers all of them.
  for (const rule of animated) for (const selector of rule.selectors) {
    expect(/\.eventCard|\.event(Row|Open|Dot|State)\b/u.test(selector), `事件动画选择器 ${selector} 必须在 .eventCard 内，才会被减弱动态规则关掉`).toBe(true)
  }
  const reduce = sheet.slice(sheet.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
  expect(reduce).toMatch(/\.eventCard::before, \.eventCard \*, \.eventCard \*::before, \.eventCard \*::after \{ animation: none !important; \}/u)
})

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
  // 运行状态的五个标记、等待数、逐行印出和扫光都在其中。
  expect(finite).toBeGreaterThanOrEqual(10)
})

it('运行状态的标记只在状态出现时闪两下或扫一次，播完停在常亮样式', () => {
  const rules = [...parseRules(readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8')), ...parseRules(readFileSync('src/renderer/workbench/Autoloop.module.css', 'utf8'))]
  const animation = (selector: string) => rules.find(rule => rule.selectors.includes(selector) && rule.declarations.some(([k]) => k === 'animation'))?.declarations.find(([k]) => k === 'animation')?.[1]
  expect(animation('.streamRunningDot')).toBe('streamPulse 1.6s ease-in-out 2')
  expect(animation('.usageRun[data-on]::before')).toBe('eventBlink 1s steps(2, jump-none) 2')
  expect(animation(".eventRow[data-status='running'] .eventDot")).toBe('eventBlink 1s steps(2, jump-none) 2')
  expect(animation(".eventRow[data-status='running'] .eventState::after")).toBe('eventBlink 1s steps(2, jump-none) 2')
  expect(animation(".eventRow[data-status='running']::after")).toBe('eventSweep 3.2s linear 1')
  expect(animation('.count::before')).toBe('autoloopBlink 1s steps(2, jump-none) 2')
  // 没有 forwards：播完回到元素本来的样式，也就是不透明、在原位。闪烁的关键帧只在中途变暗。
  for (const selector of ['.streamRunningDot', '.usageRun[data-on]::before', ".eventRow[data-status='running']::after", '.count::before']) expect(animation(selector)).not.toMatch(/forwards|both/u)
  const sheets = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8') + readFileSync('src/renderer/workbench/Autoloop.module.css', 'utf8')
  for (const name of ['streamPulse', 'eventBlink', 'autoloopBlink']) expect(sheets, name + ' 只许在中途变暗').toMatch(new RegExp('@keyframes ' + name + ' \\{ 50% \\{ opacity: [.\\d]+; \\} \\}', 'u'))
  expect(sheets).toContain('@keyframes eventSweep { from { transform: translateX(-100%); } 75% { transform: translateX(340%); } 75.01% { transform: translateX(-100%); } to { transform: translateX(0); } }')
})

it('桌面浮标只有在干活的图标会一直呼吸，只动缩放和透明度；信封飞完即收', () => {
  const page = readFileSync('src/float/float.html', 'utf8'), script = readFileSync('src/float/float.ts', 'utf8')
  const css = page.slice(page.indexOf('<style>') + 7, page.indexOf('</style>'))
  // 呼吸是用户定的：有活时一直动，活交回就停。
  expect([...css.matchAll(/^(.+?) \{ animation: (\w+) [\d.]+s ease-in-out infinite; \}$/gmu)].map(match => match.slice(1))).toEqual([['.item.busy .tile', 'breathe'], ['.item.busy .tile::before', 'glow']])
  expect([...(css + script).matchAll(/\binfinite\b/gu)]).toHaveLength(2)
  expect([...css.matchAll(/@keyframes \w+ \{ 50% \{ (\w+):[^;]+; \} \}/gu)].map(match => match[1])).toEqual(['transform', 'opacity'])
  expect([...css.matchAll(/@keyframes/gu)]).toHaveLength(2)
  expect(css).toContain('@media (prefers-reduced-motion: reduce) { .item.busy .tile, .item.busy .tile::before { animation: none; }')
  expect(script).not.toMatch(/\bInfinity\b|iterations|requestAnimationFrame/u)
  expect([...script.matchAll(/\.animate\(/gu)].length, '浮标只有弹一下和飞信封两处动画').toBe(2)
})

it('逐项限制渲染层的帧入口，已有入口只许减少；任何文件都不许出现无限动画', async () => {
  const { packageFiles } = await import('./stylesheet-scan.ts')
  const shell = 'workbench/WorkbenchShell'
  // 调度中心唯一的出帧入口：帧率上限是 loop.ts 的 FRAME_MS，失焦、隐藏、静止时不排帧，见 tests/renderer/dispatch-wave.client.spec.tsx。
  const wave = 'workbench/dispatch/loop.ts'
  const allowed = [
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

it('新记录进场只动 transform 和 opacity，每行最多两段动画，记录到位后不留常驻', () => {
  const sheet = readFileSync('src/renderer/workbench/WorkbenchShell.module.css', 'utf8').replace(/\/\*[\s\S]*?\*\//gu, ' ')
  const rules = parseRules(sheet)
  const arriving = rules.filter(rule => rule.selectors.some(selector => /\.event\w+\[data-(enter|drop)\]/u.test(selector)))
  const animated = arriving.filter(rule => rule.declarations.some(([property]) => property.startsWith('animation')))
  // 幕布、主行底色、后面的行让位：一共三段，各挂在一个选择器上。
  expect(animated.map(rule => rule.selectors.join(', '))).toEqual(['.eventRow[data-enter]::before', '.eventRow[data-enter] .eventOpen::before', '.eventRow[data-drop]'])
  for (const rule of animated) {
    const where = rule.selectors.join(', ')
    const [, value] = rule.declarations.find(([property]) => property === 'animation')!
    expect(value.split(/,(?![^(]*\))/u), where + ' 只挂一段动画').toHaveLength(1)
    expect(value, where + ' 播一次就停，播完回到元素本来的样式').not.toMatch(/\binfinite\b|\bforwards\b|\bboth\b|\balternate\b/u)
    const name = value.split(/\s+/u)[0]!
    const frames = new RegExp('@keyframes ' + name + ' \\{((?:[^{}]*\\{[^{}]*\\})+)\\s*\\}', 'u').exec(sheet)?.[1]
    expect(frames, '找不到 ' + name + ' 的关键帧').toBeDefined()
    const moved = new Set(parseRules(frames!).flatMap(frame => frame.declarations.map(([property]) => property)))
    for (const property of moved) {
      expect(['transform', 'opacity'], `${name} 动了 ${property}：进场动画只许动 transform 和 opacity，这两样由合成层播，页面不用逐帧重排重画。`
        + '要改高度、裁剪或颜色，请换成位移、缩放或一块盖在上面的半透明层').toContain(property)
    }
  }
  // 进场相关的规则本身不许写会逐帧重排重画的过渡，也不许常驻提升成独立图层。
  for (const rule of arriving) for (const [property] of rule.declarations) {
    expect(['transition', 'will-change'], rule.selectors.join(', ') + ' 不要写 ' + property).not.toContain(property)
  }
  // 两个伪元素只在 data-enter 期间存在：组件摘掉属性，它们就没了。
  for (const rule of rules) for (const selector of rule.selectors) {
    if (/\.eventRow\b[^,]*::before|\.eventOpen\b[^,]*::before/u.test(selector)) expect(selector, selector + ' 只能在 [data-enter] 期间出现').toContain('[data-enter]')
  }
  // 静止时幕布缩到零宽、底色全透明：减少动态效果和后台暂停把动画关掉时，新行照常显示。
  const declared = (selector: string, property: string) => rules.find(rule => rule.selectors.includes(selector))?.declarations.find(([name]) => name === property)?.[1]
  // 幕布和底色都分格变化：连续渐变会让屏幕每次刷新（120Hz）都重新合成一帧，分格后只有变了的那几帧才合成。
  const curtain = /^eventPrint ([\d.]+)s steps\((\d+)\) ([\d.]+)s backwards$/u.exec(declared('.eventRow[data-enter]::before', 'animation') ?? '')
  expect(curtain, '幕布要写成 eventPrint <时长> steps(<格数>) <等待> backwards').not.toBeNull()
  const flash = /^eventFlash ([\d.]+)s step-end$/u.exec(declared('.eventRow[data-enter] .eventOpen::before', 'animation') ?? '')
  expect(flash, '主行底色要分格淡出（step-end），不要改回连续渐变').not.toBeNull()
  // 底色的每一格都落在幕布的某一格上，两者在同一帧里变，不额外多合成画面。
  const [length, steps, delay] = [Number(curtain![1]) * 1000, Number(curtain![2]), Number(curtain![3]) * 1000]
  const stops = [...new RegExp('@keyframes eventFlash \\{((?:[^{}]*\\{[^{}]*\\})+)\\s*\\}', 'u').exec(sheet)![1]!.matchAll(/([\d.]+)%/gu)].map(match => Number(match[1]) / 100 * Number(flash![1]) * 1000)
  expect(stops.length).toBeGreaterThanOrEqual(8)
  for (const at of stops) {
    const tick = (at - delay) / (length / steps)
    expect(Math.abs(tick - Math.round(tick)), `底色在 ${at.toFixed(0)} 毫秒变化，没有落在幕布的格子上（每格 ${(length / steps).toFixed(1)} 毫秒，从 ${delay} 毫秒起）`).toBeLessThan(0.05)
    expect(Math.round(tick)).toBeGreaterThan(0)
    expect(Math.round(tick), `底色在 ${at.toFixed(0)} 毫秒还在变，超出了幕布的 ${steps} 格（幕布在 ${delay + length} 毫秒收完）：最后一格要对齐到幕布收完之前，否则会多合成一帧`).toBeLessThanOrEqual(steps)
  }
  expect(declared('.eventRow[data-enter]::before', 'transform')).toBe('scaleX(0)')
  expect(declared('.eventRow[data-enter] .eventOpen::before', 'opacity')).toBe('0')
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
