import { parseFileLink } from './file-link.ts'

/** Show a long local path by its file name; the full path stays available as a hover title. */
const LINE = /(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/u
const ROOTED = /^(?:~?\/|[A-Za-z]:[\\/])/u
const RELATIVE_FILE = /^(?:\.{1,2}\/)?(?:[\p{L}\p{N}_.@+-]+\/){2,}[\p{L}\p{N}_.@+-]*\.[A-Za-z0-9]{1,8}$/u
/** Rooted paths inside running prose. A URL's own path is never one: the slash follows a host. */
const IN_TEXT = /(?<![\p{L}\p{N}_.:/~\\@#%&=+-])(?:file:\/\/(?:localhost)?\/|~?\/|[A-Za-z]:[\\/])[^\s'"`<>()[\]{}（）【】《》，。；、！？]+/gu

/**
 * @param value - one token with no whitespace.
 * @returns the file name with any line suffix, or nothing when the token is not a long path.
 */
export function shortPath(value: string): string | undefined {
  if (value.length > 4096 || /\s/u.test(value)) return undefined
  let body = value
  const line = LINE.exec(value)?.[0] ?? ''
  if (/^file:\/\//iu.test(value)) {
    if (!URL.canParse(value)) return undefined
    const url = new URL(value)
    if (url.hostname || url.search) return undefined
    const file = parseFileLink(url.pathname + url.hash)
    if (!file) return undefined
    body = file.path
  } else {
    if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(value)) return undefined
    if (line) body = value.slice(0, -line.length)
  }
  if (!ROOTED.test(body) && !RELATIVE_FILE.test(body)) return undefined
  const parts = body.split(/[\\/]/u).filter(part => part !== '')
  const name = parts.at(-1)
  if (parts.length < 3 || name === undefined) return undefined
  return name + (/[\\/]$/u.test(body) ? '/' : '') + line
}

/**
 * Split prose around its rooted paths.
 * @returns the text as is when it has no long path; otherwise text pieces and `{ full, short }` pairs in order.
 */
export function splitPaths(text: string): (string | { full: string; short: string })[] {
  if (!text.includes('/') && !text.includes('\\')) return [text]
  const pieces: (string | { full: string; short: string })[] = []
  let offset = 0
  for (const match of text.matchAll(IN_TEXT)) {
    // Sentence punctuation after a path belongs to the sentence.
    const full = match[0].replace(/[.,;:!?…]+$/u, '')
    const short = shortPath(full)
    if (short === undefined) continue
    if (match.index > offset) pieces.push(text.slice(offset, match.index))
    pieces.push({ full, short })
    offset = match.index + full.length
  }
  if (offset === 0) return [text]
  if (offset < text.length) pieces.push(text.slice(offset))
  return pieces
}
