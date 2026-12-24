const CLOSING = /^[”’」』"'）)】\]]/u
const TRAILING = /^[。！？?!…]/u
const PAIRS = [['「', '」'], ['『', '』'], ['“', '”'], ['（', '）'], ['(', ')']] as const

/**
 * at 是一个句末标点后面的位置。连着的标点和收尾的引号一起算上，返回这一串到哪为止、这里是不是真说完了一句。
 * limit 是最多算到哪；它后面的字仍拿来判断。
 */
export function sentenceEnd(text: string, at: number, limit = text.length): { end: number; ends: boolean } {
  let end = at
  while (end < limit && TRAILING.test(text[end]!)) end++
  // 「a!=b」「foo?.bar」和网址里的问号、叹号、分号不是句末。
  const inside = /[!?;]/u.test(text[end - 1]!) && /[a-z\d=./_%]/iu.test(text[end] ?? '')
  const mark = end
  while (end < limit && CLOSING.test(text[end]!)) end++
  // 「要「保留？」还是删」里引用的话说完了，这一句还没完。
  const quoted = end > mark && /\S/u.test(text[end] ?? '')
  return { end, ends: !inside && !quoted && !within(text, end) }
}

/** 还在同一行的一对引号或括号中间：「「先删？还是先留？」这句改短」。没有收尾的不算一对。 */
function within(text: string, at: number) {
  const before = text.slice(text.lastIndexOf('\n', at - 1) + 1, at), stop = text.indexOf('\n', at)
  const after = text.slice(at, stop < 0 ? undefined : stop)
  return PAIRS.some(([open, close]) => before.lastIndexOf(open) > before.lastIndexOf(close) && after.includes(close))
}

/** 一行话的第一句，照原文不改字。marks 是这里认哪些句末标点，要带 g；整行没说完一句就是整行。 */
export function openingSentence(line: string, marks: RegExp): string {
  for (const mark of line.matchAll(marks)) {
    // 开头就是标点的不算一句。
    if (!mark.index) continue
    const { end, ends } = sentenceEnd(line, mark.index + mark[0].length)
    if (ends) return line.slice(0, end)
  }
  return line
}
