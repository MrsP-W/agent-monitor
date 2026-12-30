import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { motion } from '../../src/renderer/motion.ts'
import { packageFiles, packageStylesheets, parseRules } from './stylesheet-scan.ts'

const read = (path: string) => readFileSync(path, 'utf8')
const short = (path: string) => path.split('/src/renderer/')[1]!
const tokens = 'theme/motion.css'
/** 不跟统一时长走的规则，按「文件 选择器」一条条登记，写明为什么。只许减少。 */
const apart: Record<string, string> = {
  'primitives/Marquee.module.css .text[data-marquee] > .travel': '时长按文字长度算',
  'primitives/TextShimmer.module.css .sweep, .highlight': '扫光的节奏，不是状态变化',
  'workbench/MoreBelow.module.css .moreBelow': '跟着滚动条走，没有时长',
  'workbench/rooms/Rooms.module.css .tabs > div': '跟着滚动条走，没有时长',
}
const same = (value: string) => value.replace(/\s+/gu, '')

it('时长和曲线只在 theme/motion.css 里定，样式表各处只引用', () => {
  const found: string[] = [], met = new Set<string>()
  for (const path of packageStylesheets()) {
    const name = short(path)
    if (name === tokens) continue
    for (const { selectors, declarations } of parseRules(read(path))) for (const [property, value] of declarations) {
      if (!/^(?:transition|animation)(?:-duration|-delay|-timing-function)?$/u.test(property)) continue
      const own = value.replace(/var\([^()]*\)/gu, '').match(/(?<![\w-])(?:\d*\.?\d+m?s\b|ease(?:-in|-out|-in-out)?(?![\w-])|linear(?![\w-])|steps\(|cubic-bezier\()/gu)?.filter(part => !/^0m?s$/u.test(part))
      const rule = `${name} ${selectors.join(', ')}`
      if (own?.length && rule in apart) met.add(rule)
      else if (own?.length) found.push(`${rule} { ${property}: ${value} }`)
    }
  }
  expect(found, '改用 var(--motion-react / --motion-appear / --motion-move) 和 var(--motion-ease / --motion-out)；状态刚出现时闪两下用 var(--motion-pulse)').toEqual([])
  expect(Object.keys(apart).filter(rule => !met.has(rule)), '这些已经改好或者不在了，从名单里去掉').toEqual([])
})

it('状态刚出现时的闪动播完即停，不超过 4 秒', () => {
  const [, seconds, times] = /--motion-pulse: motion-pulse ([\d.]+)s [\w-]+ (\d+);/u.exec(read('src/renderer/' + tokens))!
  expect(Number(seconds) * Number(times)).toBeLessThanOrEqual(4)
})

it('实测页打包只清 build/ 里自己那一层，写成别处就停下', async () => {
  const { outputOf } = await import('../../scripts/motion-probe/vite.config.mts')
  expect(outputOf('build/motion-probe')).toMatch(/\/build\/motion-probe$/u)
  expect(outputOf('build/motion-before')).toMatch(/\/build\/motion-before$/u)
  for (const wrong of ['', '.', '..', '../..', 'build', 'build/', 'src', 'build/motion-a/../..', 'build/motion-a/b', '/tmp/motion-x']) expect(() => outputOf(wrong), wrong).toThrow('输出目录')
  const { resolveConfig } = await import('vite'), resolved = (build: object) => resolveConfig({ configFile: 'scripts/motion-probe/vite.config.mts', configLoader: 'native', build }, 'build')
  expect((await resolved({})).build.emptyOutDir).toBe(false)
  // 命令行的 --outDir 和 --emptyOutDir 就是这样传进来的。
  for (const wrong of ['../../src', '.', '../..', '../../build']) await expect(resolved({ outDir: wrong }), wrong).rejects.toThrow('输出目录')
  await expect(resolved({ emptyOutDir: true })).rejects.toThrow('emptyOutDir')
})

it('过渡写明动哪些属性，不写 all', () => {
  for (const path of packageStylesheets()) for (const { selectors, declarations } of parseRules(read(path))) for (const [property, value] of declarations) {
    if (/^transition(?:-property)?$/u.test(property)) expect(value, `${short(path)} ${selectors.join(', ')}：写明动哪几样，免得顺带把布局也动了`).not.toMatch(/(?:^|,)\s*(?:all\b|var\()/u)
  }
})

it('样式表、脚本、浮标页面和浮标窗口用的是同一套数', () => {
  const css = read('src/renderer/' + tokens), page = read('src/float/float.html')
  const of = (text: string, name: string) => new RegExp(`--motion-${name}: ([^;]+);`, 'u').exec(text)?.[1]
  for (const name of ['react', 'appear', 'move'] as const) expect(of(css, name)).toBe(motion[name] + 'ms')
  for (const name of ['ease', 'out'] as const) expect(same(of(css, name)!)).toBe(same(motion[name]))
  for (const name of ['react', 'appear', 'ease', 'out']) expect(of(page, name), '浮标页面的 --motion-' + name).toBe(of(css, name))
  expect(read('src/float/float.ts')).toContain(`{ appear: ${motion.appear}, move: ${motion.move}, out: '${motion.out}' }`)
  expect(read('src/main/float.ts')).toContain(`{ react: ${motion.react}, appear: ${motion.appear}, move: ${motion.move} }`)
})

it('系统要求减少动态效果时，几个变量一起归零，脚本也不播', () => {
  const css = read('src/renderer/' + tokens)
  expect(css).toContain('@media (prefers-reduced-motion: reduce) {\n  :root { --motion-react: 0s; --motion-appear: 0s; --motion-move: 0s; --motion-pulse: none; }\n}')
  // 播动画的地方都先问过 canMove；它看窗口在不在前面和系统设置。
  const script = read('src/renderer/motion.ts')
  expect(script).toMatch(/canMove = \(\) => foregroundSnapshot\(\) && [^\n]*prefers-reduced-motion: no-preference/u)
  expect(read('src/main/float.ts')).toContain('getAnimationSettings().prefersReducedMotion')
})

it('选中的底色画在 ::before 上，useSlide 才滑得动', () => {
  const sheets = packageStylesheets().map(read).join('\n')
  for (const name of ['navItem', 'feedFilters', 'themeButton', 'projectHead', 'sideTabs', 'tab', 'seg']) {
    expect(sheets, `.${name} 选中的那个要有 ::before`).toMatch(new RegExp(`\\.${name}(?![\\w-])[^,{]*\\[aria-(?:pressed|current|selected)=[^,{]*(?:,[^{]*\\))?::before`, 'u'))
  }
  const used = packageFiles(name => name.endsWith('.tsx')).reduce((count, path) => count + [...read(path).matchAll(/\buseSlide</gu)].length, 0)
  expect(used, '新加一组可切换的按钮并用了 useSlide，把它的类名也加进上面的名单').toBe(7)
})

it('会话详情里的对话留在自己的格子里：脱离格子只许写给总览那两栏', () => {
  const css = read('src/renderer/workbench/WorkbenchShell.module.css').replace(/\/\*[\s\S]*?\*\//gu, '')
  const loose = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)]
    .filter(([, selector, body]) => /\.conversation\)?$|\.conversation[,)]/u.test(selector!.trim()) && /position:\s*absolute/u.test(body!))
    .map(([, selector]) => selector!.trim()).filter(selector => !selector.includes('.board > '))
  expect(loose, '.conversation 在会话详情里也用；写成绝对定位要限定在 `.board >` 下面，不然会盖住返回按钮和文件清单').toEqual([])
  expect(css).toContain('.board > :is(.conversation, .eventCard) { position: absolute;')
})

it('滚到某一处只走 bringIntoView', () => {
  const direct = packageFiles(name => /\.tsx?$/u.test(name)).filter(path => !path.endsWith('src/renderer/motion.ts') && read(path).includes('scrollIntoView'))
  expect(direct, '改用 motion.ts 的 bringIntoView：直接滚的话，外面正在展开时等于没滚，要看的那一条露不出来').toEqual([])
})
