// 量动效：node scripts/motion-probe/measure.mjs [截图放哪] [对照页面的 index.html]。改前、改后各跑一次，数字才能比。
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { open } from './chrome.mjs'

const [out = 'build/motion-shots', from] = process.argv.slice(2)
mkdirSync(out, { recursive: true })
const url = from && pathToFileURL(resolve(from)).href
/** 页面里用的几个小工具。 */
const tools = `
  const wait = ms => new Promise(done => setTimeout(done, ms))
  const button = (text, inside = document) => [...inside.querySelectorAll('button, summary, [role=tab]')].find(one => !one.closest('[aria-hidden=true]') && one.textContent.trim().startsWith(text))
  const page = name => [...document.querySelectorAll('nav button')].find(one => (one.getAttribute('aria-label') ?? one.title ?? '').includes(name) || one.textContent.includes(name)).click()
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
  筛选来回点: `const group = document.querySelector('[role=group][aria-label="来源筛选"]') ?? document.querySelectorAll('main [role=group]')[0]; const all = [...group.querySelectorAll('button')]; for (let i = 0; i < 12; i++) { all[i % all.length].click(); await wait(110) }`,
  展开收起反复点: `const list = [...document.querySelectorAll('[data-monitor-region=conversation] details > summary')].slice(0, 2); for (let i = 0; i < 10; i++) { list[i % list.length]?.click(); await wait(130) }`,
  一件做完: `probe.finish(0); await wait(400); probe.finish(1)`,
  长对话滚动: `const log = document.querySelector('[role=log]'); for (let i = 0; i < 80; i++) { log.scrollTop += 60; await new Promise(requestAnimationFrame) }`,
}
const report = {}
{
  const p = await open({ long: true, url })
  for (const [name, act] of Object.entries(scenes)) report[name] = await p.run(`${tools} return frames(1600, async () => { ${act} })`)
  report.报错 = p.errors
  await p.close()
}
console.table(Object.fromEntries(Object.entries(report).filter(([name]) => name !== '报错')))
if (report.报错.length) console.log('报错', report.报错)
writeFileSync(join(out, '帧率.json'), JSON.stringify(report, null, 1))
