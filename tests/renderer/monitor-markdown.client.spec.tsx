// @vitest-environment jsdom
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MarkdownText, type MarkdownLabels } from '../../src/renderer/primitives/markdown/MarkdownText.tsx'

import { MarkdownDelegateProvider } from '../../src/renderer/primitives/markdown/MarkdownDelegate.tsx'

const labels: MarkdownLabels = { code: { copyLabel: '复制', copiedLabel: '已复制' }, footnotes: '脚注' }
const source = (path: string) => readFileSync(resolve('src/renderer', path), 'utf8')
afterEach(cleanup)

it('keeps dollar amounts as text in a read-only document and still renders explicit formulas', () => {
  const view = render(<MarkdownText text={'两本绘本分别为 $5 和 $12，合计 $17。\n\n$$E = mc^2$$\n\n行内 \\(a+b\\) 也算公式。'} labels={labels} readOnly />)
  expect(view.container.querySelector('p')?.textContent).toBe('两本绘本分别为 $5 和 $12，合计 $17。')
  expect(view.container.querySelector('p')?.querySelector('.katex')).toBeNull()
  expect(view.container.querySelectorAll('.katex').length).toBeGreaterThanOrEqual(2)
})

it('shows links and images as plain text in a read-only document: no anchor, no image request', () => {
  const text = [
    '见 [示例书单](https://example.com/demo-books)、[本地文件](file:///etc/hosts)、[编辑器](vscode://file/a.ts)、[共享盘](smb://host/share)。',
    '裸地址 https://example.com/a 和 <https://example.com/b>，行内代码 `https://example.com/c`。',
    '引用式 [文档][doc]。',
    '![架构图](https://example.com/a.png) ![本地图](/tmp/a.png) [![徽章](https://example.com/b.svg)](https://example.com/ci)',
    '',
    '[doc]: https://example.com/doc',
  ].join('\n\n')
  const view = render(<MarkdownText text={text} labels={labels} readOnly />)
  expect(view.container.querySelector('a')).toBeNull()
  expect(view.container.querySelector('img')).toBeNull()
  const shown = view.container.textContent ?? ''
  for (const kept of [
    '示例书单（https://example.com/demo-books）', '本地文件（file:///etc/hosts）', '编辑器（vscode://file/a.ts）', '共享盘（smb://host/share）',
    '裸地址 https://example.com/a 和 https://example.com/b，行内代码 https://example.com/c。',
    '文档（https://example.com/doc）', '架构图（https://example.com/a.png）', '徽章（https://example.com/b.svg）（https://example.com/ci）',
  ]) expect(shown).toContain(kept)
})

it('leaves links, images and single-dollar formulas alone outside read-only documents', () => {
  const view = render(<MarkdownText text={'[示例书单](https://example.com/demo-books) ![图](https://example.com/a.png) $a+b$'} labels={labels} />)
  expect(view.container.querySelector('a')?.getAttribute('href')).toBe('https://example.com/demo-books')
  expect(view.container.querySelector('img')).not.toBeNull()
  expect(view.container.querySelector('.katex')).not.toBeNull()
})

// 监控台里每一处 Markdown（回复、提问、卡片展开原文）都走只读渲染，网页链接交给主进程打开。
it('renders every Markdown block under the workbench read-only', () => {
  const dir = resolve('src/renderer/workbench')
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.tsx'))
  let count = 0
  for (const file of files) for (const use of readFileSync(resolve(dir, file), 'utf8').match(/<MarkdownText\b[^>]*>/gu) ?? []) {
    count += 1
    expect(use, `${file} 里的 <MarkdownText> 要加 readOnly 属性：网页链接由主进程打开，图片只显示文字`).toMatch(/\breadOnly\b/u)
  }
  expect(count).toBeGreaterThanOrEqual(2)
})

it('keeps unreferenced link and footnote definitions as written in a read-only document', () => {
  const text = '正文见 [文档][doc] 和脚注[^used]。\n\n[doc]: https://example.com/doc\n[备忘]: 周五读童话\n[doc]: https://example.com/second\n\n[^used]: 用到的脚注\n\n[^todo]: 还没写完的想法'
  const view = render(<MarkdownText text={text} labels={labels} readOnly />)
  const paragraphs = [...view.container.querySelectorAll(':scope > div > p')].map(p => p.textContent)
  expect(paragraphs).toContain('[备忘]: 周五读童话')
  expect(paragraphs).toContain('[doc]: https://example.com/second')
  expect(paragraphs).toContain('[^todo]: 还没写完的想法')
  // 被引用的定义照旧不重复显示：链接就地生效，脚注在文末。
  expect(paragraphs).not.toContain('[doc]: https://example.com/doc')
  expect(paragraphs).not.toContain('[^used]: 用到的脚注')
  expect(view.container.querySelector('[data-footnotes]')?.textContent).toContain('用到的脚注')
  // 折叠预览只显示边界以内的部分。
  const folded = render(<MarkdownText text={'开头\n\n[备忘]: 周五读童话'} previewLimit={10} labels={labels} readOnly />)
  expect(folded.container.textContent).toBe('开头\n[备忘]: ')
  // 可编辑文档的行为不变。
  expect(render(<MarkdownText text={'[备忘]: 周五读童话'} labels={labels} />).container.textContent).toBe('')
})

it('clips a previewed code block where the boundary falls in the source, not past it', () => {
  const lines = Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 行代码`)
  const text = '说明\n\n```typescript\n' + lines.join('\n') + '\n```\n'
  const cut = text.indexOf('第 9 行代码') - 1
  const shown = (source: string, limit: number) => render(<MarkdownText text={source} previewLimit={limit} labels={labels} readOnly />).container.querySelector('pre')?.textContent
  expect(shown(text, cut)).toBe(lines.slice(0, 8).join('\n'))
  expect(shown(text, cut + 4)).toBe(lines.slice(0, 8).join('\n') + '\n第 9')
  // 引用里的代码块：每行前面的引用符号不算正文。
  const quoted = '> ```\n' + lines.map(line => '> ' + line).join('\n') + '\n> ```\n'
  expect(shown(quoted, quoted.indexOf('> 第 3 行代码') - 1)).toBe(lines.slice(0, 2).join('\n'))
  // 缩进代码块：缩进不算正文。
  const indented = '说明\n\n' + lines.map(line => '    ' + line).join('\n') + '\n'
  expect(shown(indented, indented.indexOf('    第 4 行代码') - 1)).toBe(lines.slice(0, 3).join('\n'))
  expect(shown(text, Infinity)).toBe(lines.join('\n'))
})

it('puts a literal HTML block in a paragraph in a read-only document so typed line breaks survive', () => {
  const view = render(<MarkdownText text={'示例：\n\n<div>第一行</div>\n<div>第二行</div>\n\n> <span>引用里</span>\n> <span>两行</span>'} labels={labels} readOnly />)
  expect([...view.container.querySelectorAll('p')].map(p => p.textContent)).toEqual(['示例：', '<div>第一行</div>\n<div>第二行</div>', '<span>引用里</span>\n<span>两行</span>'])
  expect(view.container.querySelector('span, p div')).toBeNull()
  expect(view.container.firstElementChild?.querySelector(':scope > div')).toBeNull()
})

// A reply body is block content: only the name/time row of a message may be a flex row.
it('keeps the flex row of a chat message to its name/time line and the sheet free of trailing blank lines', () => {
  const sheet = source('workbench/WorkbenchShell.module.css')
  expect(sheet, '把选择器收窄到 .chatMessage > div:first-child，别让回复正文变成 flex').not.toMatch(/\.chatMessage > div\s*\{/u)
  expect(sheet.endsWith('}\n') && !sheet.endsWith('\n\n'), '样式文件结尾只留一个换行').toBe(true)
})

it('activates only HTTP(S) links in offline replies, preserving the full destination and disabling image loading', () => {
  const open = vi.fn()
  const url = 'https://example.test/reports/' + 'a'.repeat(180) + '?page=3'
  const view = render(<MarkdownDelegateProvider openExternalLink={open}><MarkdownText readOnly labels={labels}
    text={`[报告](${url}) 和 ${url} 以及 [文件](file:///tmp/x) ![图](https://example.test/image)`} /></MarkdownDelegateProvider>)
  const links = view.getAllByRole('link')
  expect(links.map(link => link.textContent)).toEqual(['报告', 'example.test'])
  for (const link of links) {
    expect(link.title).toBe(url)
    fireEvent.click(link)
  }
  expect(open.mock.calls).toEqual([[url], [url]])
  expect(view.container.querySelector('img,a[href]')).toBeNull()
})

it('keeps the reply usable after the host rejects a link activation', async () => {
  const open = vi.fn().mockRejectedValueOnce(new Error('opener unavailable')).mockResolvedValueOnce(true)
  const view = render(<MarkdownDelegateProvider openExternalLink={open}><MarkdownText readOnly labels={labels}
    text="[报告](https://example.test/report)" /></MarkdownDelegateProvider>)
  const link = view.getByRole('link', { name: '报告' })
  fireEvent.click(link)
  await new Promise(resolve => setTimeout(resolve, 0))
  fireEvent.click(link)
  expect(open).toHaveBeenCalledTimes(2)
})
