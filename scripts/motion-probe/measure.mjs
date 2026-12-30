// 量动效：node scripts/motion-probe/measure.mjs [截图放哪] [对照页面的 index.html]。改前、改后各跑一次，数字才能比。
// 全程一个浏览器。先量帧，再逐种窗口大小、日间夜间检查有没有溢出和残影，最后打开「减少动态效果」确认什么都不播。找不到要点的东西、有报错或检查没过，以退出码 1 结束。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { open } from './chrome.mjs'

const [out = 'build/motion-shots', from] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
const url = from && pathToFileURL(resolve(from)).href
/** 页面里用的几个小工具。找不到就报错，不空跑。 */
const tools = `
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const must = (one, name) => { if (!one) throw new Error('页面上没有：' + name); return one }
  const button = text => must([...document.querySelectorAll('button')].find(one => !one.closest('[aria-hidden=true]') && one.textContent.trim().startsWith(text)), text)
  const page = name => must([...document.querySelectorAll('nav button')].find(one => (one.getAttribute('aria-label') ?? one.title ?? '').includes(name) || one.textContent.includes(name)), name).click()
  const ghosts = () => document.querySelectorAll('[inert][aria-hidden=true]').length
  const frames = async (ms, act) => {
    const gaps = [], longs = []; let last, live = true
    const watch = new PerformanceObserver(list => longs.push(...list.getEntries().map(one => Math.round(one.duration)))); watch.observe({ entryTypes: ['longtask'] })
    const tick = now => { if (last !== undefined) gaps.push(now - last); last = now; if (live) requestAnimationFrame(tick) }
    requestAnimationFrame(tick); await wait(60); gaps.length = 0
    const done = act(); await wait(ms); await done; live = false; watch.disconnect()
    const order = gaps.toSorted((a, b) => a - b), one = value => Math.round(value * 10) / 10
    return { 帧数: gaps.length, 每秒: Math.round(gaps.length / gaps.reduce((a, b) => a + b, 0) * 1000), 中位: one(order[order.length >> 1]), 九五: one(order[Math.floor(order.length * .95)]), 最长: one(order.at(-1)), 掉帧: gaps.filter(gap => gap > 25).length, 长任务: longs }
  }
`
const scenes = {
  换页来回: `for (const name of ['项目用量', '设置', '总览', '调度', '总览']) { page(name); await wait(230) }`,
  新记录连着到: `for (let i = 0; i < 8; i++) { probe.grow(i % 3); await wait(180) }`,
  长事件清单里来新记录: `button('事件').click(); await wait(200); for (let i = 0; i < 7; i++) { probe.grow(i % 3); await wait(180) }`,
  页签来回切: `for (let i = 0; i < 12; i++) { button(i % 2 ? '事件' : '进度').click(); await wait(110) }`,
  筛选来回点: `const all = [...must(document.querySelector('[role=group][aria-label="来源筛选"]') ?? document.querySelector('main [role=group]'), '来源筛选').querySelectorAll('button')]; for (let i = 0; i < 12; i++) { all[i % all.length].click(); await wait(110) }`,
  同一项展开到一半又收: `const one = must(document.querySelector('[data-monitor-region=conversation] details > summary'), '能展开的'); for (let i = 0; i < 14; i++) { one.click(); await wait(90) }`,
  会话清单开到一半又关: `for (let i = 0; i < 14; i++) { must([...document.querySelectorAll('button[aria-expanded]')].find(one => /个会话/.test(one.textContent)), '会话清单').click(); await wait(80) }`,
  一件做完: `button('全部').click(); button('进度').click(); await wait(200); const rows = () => [...document.querySelectorAll('[data-monitor-region=progress] section')].map(one => one.querySelectorAll('li').length).join(); const before = rows(); probe.finish(0); await wait(500); if (rows() === before) throw new Error('做完以后清单没有变'); probe.finish(1)`,
  长对话滚动: `const log = must(document.querySelector('[role=log]'), '对话'); for (let i = 0; i < 80; i++) { log.scrollTop += 60; await new Promise(requestAnimationFrame) }`,
}
const report = {}, wrong = []
const p = await open({ long: true, url })
for (const [name, act] of Object.entries(scenes)) {
  report[name] = await p.run(`${tools} return frames(1600, async () => { ${act} })`)
  await p.wait(400)
  const left = await p.run(`${tools} return ghosts()`)
  if (left) wrong.push(`${name}：播完还留着 ${left} 个影子`)
}
console.table(report)
for (const [width, height] of [[320, 640], [390, 800], [700, 860], [900, 700], [1440, 900], [1920, 1080]]) {
  await p.size(width, height)
  for (const theme of ['日间', '夜间']) {
    await p.run(`${tools} button('${theme}').click(); await wait(300)`)
    for (const name of ['总览', '调度', '项目用量', '设置']) {
      const over = await p.run(`${tools} page('${name}'); await wait(300); const root = document.documentElement; return [Math.max(root.scrollWidth, document.body.scrollWidth) - innerWidth, ghosts()]`)
      if (over[0] > 0 || over[1]) wrong.push(`${width}×${height} ${theme} ${name}：横向多出 ${over[0]}，影子 ${over[1]}`)
      if (name === '总览') await p.shot(join(out, `${width}-${theme}.png`))
    }
  }
}
// 会话详情：对话不能盖住返回按钮、文件清单和别的栏。总览的布局改动误伤过这一页。
for (const [width, height] of [[390, 800], [800, 700], [1100, 800], [1440, 900], [1920, 1080]]) {
  await p.size(width, height)
  const covered = await p.run(`${tools} page('总览'); await wait(250)
    must([...document.querySelectorAll('button[aria-expanded]')].find(one => /个会话/.test(one.textContent)), '会话清单').click(); await wait(300)
    must(document.querySelector('[role=region][aria-label*=会话] button'), '清单里的会话').click(); await wait(350)
    button('查看会话详情').click(); await wait(350)
    const talk = must(document.querySelector('[data-monitor-region=detail-talk]'), '详情里的对话')
    const found = [...document.querySelectorAll('[data-monitor-region=detail] button')].filter(one => {
      const at = one.getBoundingClientRect(), x = at.left + at.width / 2, y = at.top + at.height / 2
      return at.width && !talk.contains(one) && talk.contains(document.elementFromPoint(x, y))
    }).map(one => one.textContent.slice(0, 12))
    button('← 返回').click(); await wait(250)
    if (document.querySelector('[data-monitor-region=detail]')) found.push('返回按钮点了没用')
    return found`)
  await p.wait(100)
  if (covered.length) wrong.push(`${width}×${height} 会话详情：对话盖住了「${covered.join('、')}」`)
}
// 从提醒跳到收着的卡片清单里靠后的一张：要整张露出来。展开动画会让清单滚不动，出过这个错。
await p.run(`const at = Date.now(); probe.change(0, { attentions: Array.from({ length: 9 }, (_, i) => ({ id: 'x' + i, kind: 'approval', at: at - i * 60000, native: { kind: 'question', questions: [{ question: '第 ' + i + ' 件：图片存哪一份？', header: '图片', multiSelect: false, options: [{ label: '原图', description: '清楚' }] }] } })) })`)
for (const [width, height] of [[390, 800], [1440, 900]]) {
  await p.size(width, height)
  const hidden = await p.run(`${tools} page('总览'); button('进度').click(); await wait(400); const missed = []
    for (const i of [8, 4]) {
      const fold = must(document.querySelector('[data-monitor-region=stuck] > button'), '等你处理的卡片')
      if (fold.getAttribute('aria-expanded') === 'true') { fold.click(); await wait(400) }
      must(document.querySelectorAll('[data-monitor-region=progress] section:first-of-type li button')[i], '进度里第 ' + (i + 1) + ' 件').click(); await wait(500)
      const card = document.activeElement.closest('article'), box = card?.parentElement.getBoundingClientRect(), at = card?.getBoundingClientRect()
      if (!card || Math.min(at.bottom, box.bottom) - Math.max(at.top, box.top) < Math.min(at.height, box.height) - 2) missed.push(i + 1)
    }
    return missed`)
  if (hidden.length) wrong.push(`${width}×${height} 从提醒跳过去：第 ${hidden.join('、')} 件没露出来`)
}
await p.size(1440, 900)
await p.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
// 跟着滚动条走的遮罩也算在 getAnimations 里，它没有时长，不算在播。
const moving = await p.run(`${tools} page('总览'); await wait(200); let most = 0
  const watch = setInterval(() => { most = Math.max(most, document.getAnimations().filter(one => one.timeline === document.timeline && one.effect.getComputedTiming().duration > 0).length) }, 4)
  for (const act of [() => probe.grow(2), () => button('事件').click(), () => probe.grow(2), () => button('进度').click(), () => probe.finish(2), ...['设置', '调度', '项目用量', '总览'].map(name => () => page(name))]) { act(); await wait(90) }
  clearInterval(watch); return [most, ghosts()]`)
if (moving[0] || moving[1]) wrong.push(`减少动态效果时还有 ${moving[0]} 段在播，影子 ${moving[1]}`)
wrong.push(...p.errors)
await p.close()
console.log(wrong.length ? '没过：\n' + wrong.join('\n') : '6 种窗口大小、日间夜间、4 个页面都没有溢出和残影；会话详情没有盖住别的栏；从提醒跳过去的卡片都露出来了；减少动态效果时什么都不播；没有报错')
writeFileSync(join(out, '帧率.json'), JSON.stringify({ ...report, 没过: wrong }, null, 1))
if (wrong.length) process.exitCode = 1
