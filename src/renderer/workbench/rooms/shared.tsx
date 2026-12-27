import { mentions } from '../../../shared/rooms.ts'
export { stampText } from '../monitor/dispatch-view.ts'

/** 说的话接在原有草稿后面：两边都是英文字母或数字才空一格，中文直接接上。 */
export const joinSpeech = (base: string, heard: string) =>
  !heard ? base : !base || /\s$/u.test(base) || !/[A-Za-z0-9]$/u.test(base) || !/^[A-Za-z0-9]/u.test(heard) ? base + heard : `${base} ${heard}`

/** 给消息里的「@岗位名」上颜色：现在负责它的那一家的。用浏览器的文字高亮，不动 Markdown 画出来的节点；返回撤销的办法。 */
export function markMentions(box: HTMLElement, members: readonly { name: string; agent: string }[], source: string): () => void {
  if (members.length === 0 || typeof Highlight === 'undefined' || !CSS.highlights) return () => {}
  const added: [Highlight, Range][] = []
  // Markdown 会去掉围栏，也会把跨行的反引号合到一个节点。点名按原文识别，渲染后的 @ 只用于定位。
  const calledAt = new Map(mentions(source, members).map(hit => [hit.start, hit]))
  let cursor = 0
  const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = node.nodeValue ?? ''
    if (!value.includes('@')) continue
    const markdown = node.parentElement?.closest('[data-markdown-variant]')
    const hits = []
    if (markdown) {
      for (const { index } of value.matchAll(/@/gu)) {
        const at = source.indexOf('@', cursor)
        if (at < 0) break
        cursor = at + 1
        const hit = calledAt.get(at)
        if (hit && value.startsWith(source.slice(at, hit.end), index)) hits.push({ start: index, end: index + hit.end - at, name: hit.name })
      }
    } else hits.push(...mentions(value, members))
    for (const { start, end, name: called } of hits) {
      const agent = members.find(member => member.name === called)?.agent
      if (!agent) continue
      const range = new Range(), name = `dispatch-at-${agent}`
      range.setStart(node, start); range.setEnd(node, end)
      let mark = CSS.highlights.get(name)
      if (!mark) CSS.highlights.set(name, mark = new Highlight())
      mark.add(range); added.push([mark, range])
    }
  }
  return () => { for (const [mark, range] of added) mark.delete(range) }
}
