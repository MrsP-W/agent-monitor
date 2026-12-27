import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

const folder = new URL('../../src/renderer/workbench/', import.meta.url), read = (path: string) => readFileSync(new URL(path, folder), 'utf8')
const page = read('DispatchPage.module.css')
const rule = (sheet: string, selector: string) => sheet.split('\n').find(line => line.startsWith(`${selector} {`)) ?? ''

/** 一直占满整格的页：还没定下来看什么时是空的。 */
const FULL = [/data-blank/u]
it('占聊天位置的每一页，外框都收到内容高，大窗口里不剩一大块白的', () => {
  expect(rule(page, '.chat:is([data-committee], [data-fit])')).toMatch(/align-self: start; max-height: 100%;/u)
  const frames = readdirSync(folder).filter(name => /^Dispatch.*\.tsx$/u.test(name)).flatMap(name => [...read(name).matchAll(/<(?:section|div)[^\n]*?(?:css|page)\.chat\b[^\n]*/gu)].map(([tag]) => ({ name, tag })))
  expect(frames.length).toBeGreaterThan(1)
  const bare = frames.filter(({ name, tag }) => !/data-fit|data-committee/u.test(tag) && !FULL.some(ok => ok.test(name) || ok.test(tag)))
  expect(bare.map(({ name, tag }) => `${name}：${tag.slice(0, 90)}`), '给这一页的外框加 data-fit；真要占满就写进 FULL 并说明为什么').toEqual([])
})

// 新加一个自己量宽度的框，也要先把窗口从小拉到大、再拉回来看过，里面的字还在，才登记到这里。
it('自己量宽度的框都登记过：新加的先查过窗口变大时里面的字还在不在', () => {
  const found = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.module.css')).sort().flatMap(name =>
    [...read(name).replace(/\/\*[\s\S]*?\*\//gu, '').matchAll(/([^{}]+)\{[^{}]*container-type: (?:inline-)?size/gu)].map(([, selector]) => `${name} ${selector!.trim()}`))
  expect(found).toMatchInlineSnapshot(`
    [
      "DispatchCommittee.module.css .flow",
      "DispatchPage.module.css .chat",
      "DispatchPage.module.css .role",
      "WorkbenchShell.module.css .monitorSettings",
      "WorkbenchShell.module.css .settingsGroup, .harnessSettings",
      "WorkbenchShell.module.css .detailPage",
      "WorkbenchShell.module.css .detailPage .ioTableWrap",
      "WorkbenchShell.module.css .shell[data-monitor] .eventCard",
      "WorkbenchShell.module.css .shell[data-monitor] .conversation",
      "WorkbenchShell.module.css .stuckDeck",
      "WorkbenchShell.module.css .away",
      "WorkbenchShell.module.css .projectBody",
      "WorkbenchShell.module.css .projectPane",
      "dispatch/DispatchWave.module.css .wave",
    ]
  `)
})

it('默认分工每张卡一样宽：一行几张和一家占几列用同一个数，不会一个变了另一个没跟上', () => {
  expect(rule(page, ".rCols[data-by='agent']")).toContain('repeat(var(--cols), minmax(0, 1fr))')
  expect(rule(page, '.rGroup')).toContain('grid-column: span min(var(--n), var(--cols))')
  expect(rule(page, '.rGroup > ul')).toContain('grid-template-columns: subgrid')
})

it('单行下拉框最宽 360', () => {
  expect(rule(page, '.pick')).toContain('max-width: 360px')
})
