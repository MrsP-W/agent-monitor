/**
 * Untrusted assistant-Markdown renderer over the direct mdast pipeline:
 * `parse.ts` grammars, the incremental streaming parser, and `render.tsx`.
 * While a message streams, all but the trailing two blocks freeze as cached
 * React elements and only the source tail behind them re-parses per chunk,
 * so per-chunk work tracks the tail size instead of the whole reply. Frozen
 * blocks keep their source-offset keys when they cross the freeze boundary,
 * so React reconciles instead of remounting. Known deviation while
 * streaming: a reference-style link or footnote whose definition sits on the
 * other side of the freeze boundary renders literally until the settled
 * full parse self-heals it.
 */

import type { Nodes } from 'mdast'
import { memo, useMemo, useRef } from 'react'
import type { ReactNode } from 'react'
import clsx from 'clsx'
import { copyKatexAsTex } from './copy-tex.ts'
import { IncrementalMarkdownParser } from './incremental.ts'
import { parseGfm, parseGfmWithMath } from './parse.ts'
import {
  collectReferenceTargets, createReferenceTargets, renderBlocks, renderFootnoteSection,
  unusedDefinitionStarts, wrapBlockChildren,
} from './render.tsx'
import type { MarkdownFileMentions, MarkdownLabels, MarkdownPathImages, MarkdownRenderContext, ReferenceTargets } from './render.tsx'
import 'katex/dist/katex.min.css'
import css from './MarkdownText.module.css'

export type { MarkdownCodeLabels, MarkdownFileMentions, MarkdownLabels, MarkdownPathImages } from './render.tsx'

/**
 * 代码块的正文按它在原文里的位置截断：围栏那一行、缩进和引用前缀不算进正文，
 * 所以逐行对照原文，预览边界落在第几行，正文就停在第几行。
 */
function previewCode(value: string, text: string, start: number, end: number): string {
  const opening = /^(?:`{3,}|~{3,})/u.test(text.slice(start, start + 3))
  const firstBreak = text.indexOf('\n', start)
  const content = opening ? (firstBreak === -1 ? text.length : firstBreak + 1) : text.lastIndexOf('\n', start - 1) + 1
  if (content >= end) return ''
  const source = text.slice(content).split('\n')
  const lines = value.split('\n')
  const kept: string[] = []
  let offset = content
  for (const [index, line] of lines.entries()) {
    const whole = (source[index] ?? line).replace(/\r$/u, '')
    if (offset + whole.length <= end) kept.push(line)
    else {
      // 原文这一行比正文多出来的是前缀（缩进、引用符号），先扣掉再截。
      kept.push(line.slice(0, Math.max(0, end - offset - Math.max(0, whole.length - line.length))))
      break
    }
    offset += (source[index] ?? line).length + 1
    if (offset >= end) break
  }
  return kept.join('\n')
}

/** Clip the parsed document. A visible link always keeps its original destination and label. */
function previewNodes<T extends Nodes>(nodes: readonly T[], end: number, text: string): T[] {
  const visible: T[] = []
  for (const node of nodes) {
    const start = node.position?.start.offset ?? 0
    if (start >= end) break
    // 定义行没有子节点，跨过边界时也留下：要不要显示、显示到哪里由渲染时按截好的原文决定。
    if ((node.position?.end.offset ?? 0) <= end || node.type === 'link' || node.type === 'linkReference' || node.type === 'definition') visible.push(node)
    else if ('children' in node) visible.push({ ...node, children: previewNodes<Nodes>(node.children, end, text) })
    else if (node.type === 'code') visible.push({ ...node, value: previewCode(node.value, text, start, end) })
    else if ('value' in node) visible.push({ ...node, value: node.value.slice(0, end - start) })
  }
  return visible
}

/** One settled full render: parse with math, resolve references, append the footnote section. */
function renderSettled(
  text: string,
  labels: MarkdownLabels,
  fileMentions: MarkdownFileMentions | undefined,
  pathImages: MarkdownPathImages | undefined,
  omitHtml: boolean,
  readOnly: boolean,
  previewLimit?: number,
): ReactNode[] {
  const root = parseGfmWithMath(text, !readOnly)
  const targets = createReferenceTargets()
  collectReferenceTargets(root.children, targets)
  const context: MarkdownRenderContext = {
    streaming: false,
    labels,
    fileMentions,
    pathImages,
    omitHtml,
    readOnly,
    targets,
    footnoteOrder: [],
    footnoteCounts: new Map(),
    literalDefinitions: readOnly ? { source: previewLimit === undefined ? text : text.slice(0, previewLimit), starts: unusedDefinitionStarts(root.children, targets) } : undefined,
  }
  const blocks = wrapBlockChildren(
    renderBlocks((previewLimit === undefined ? root.children : previewNodes(root.children, previewLimit, text)).map((node, index) => ({
      node,
      /* v8 ignore next -- parseFull uses parseGfm, which stamps every top-level node. */
      key: node.position?.start.offset ?? -(index + 1),
    })), context),
    false,
  )
  const section = renderFootnoteSection(context)
  return section === null ? blocks : [...blocks, '\n', section]
}

/**
 * Streaming render state for one growing message: the incremental parser,
 * the frozen blocks' cached elements, and the reference/footnote state their
 * rendering consumed (footnote numbering assigned to frozen references is
 * final, so the tail continues from a copy of it each frame).
 */
class StreamingRenderer {
  private readonly parser = new IncrementalMarkdownParser(parseGfm)
  private generation = -1
  private frozenCount = 0
  private frozenElements: ReactNode[] = []
  private frozenTargets: ReferenceTargets = createReferenceTargets()
  private frozenFootnoteOrder: string[] = []
  private frozenFootnoteCounts = new Map<string, number>()
  private lastText: string | null = null
  private lastRendered: ReactNode[] = []

  /**
   * @param labels - Localized Markdown chrome baked into cached elements; the owner replaces the renderer when it changes.
   * @param omitHtml - Whether raw HTML renders nothing; the owner replaces the renderer when it changes.
   * @param readOnly - Whether to render offline and delegate HTTP(S) clicks; the owner replaces the renderer when it changes.
   */
  constructor(private readonly labels: MarkdownLabels, readonly omitHtml: boolean, readonly readOnly: boolean) {}

  /**
   * Render the current accumulated text. Idempotent per text value, so React
   * may re-execute the calling render freely.
   * @param text - The full accumulated markdown source.
   * @returns Frozen elements, re-rendered tail, and the footnote section.
   */
  render(text: string): ReactNode[] {
    if (text === this.lastText) return this.lastRendered
    const { frozen, tail, generation } = this.parser.update(text)
    if (generation !== this.generation) {
      this.generation = generation
      this.frozenCount = 0
      this.frozenElements = []
      this.frozenTargets = createReferenceTargets()
      this.frozenFootnoteOrder = []
      this.frozenFootnoteCounts = new Map()
    }
    const newlyFrozen = frozen.slice(this.frozenCount)
    collectReferenceTargets(newlyFrozen.map(block => block.node), this.frozenTargets)
    // Targets visible this frame: everything frozen so far plus the current
    // tail parse — a newly frozen block's references resolved against the
    // same parse tree its definitions came from.
    const frameTargets: ReferenceTargets = {
      definitions: new Map(this.frozenTargets.definitions),
      footnotes: new Map(this.frozenTargets.footnotes),
    }
    collectReferenceTargets(tail.map(block => block.node), frameTargets)
    if (newlyFrozen.length > 0) {
      const frozenContext: MarkdownRenderContext = {
        streaming: true,
        labels: this.labels,
        fileMentions: undefined,
        pathImages: undefined,
        omitHtml: this.omitHtml,
        readOnly: this.readOnly,
        targets: frameTargets,
        footnoteOrder: this.frozenFootnoteOrder,
        footnoteCounts: this.frozenFootnoteCounts,
      }
      // Separator newlines are cached alongside the elements so the
      // assembled children match the settled pipeline's block wrapping.
      const batch = [...this.frozenElements]
      for (const element of renderBlocks(newlyFrozen, frozenContext)) {
        if (batch.length > 0) batch.push('\n')
        batch.push(element)
      }
      this.frozenElements = batch
      this.frozenCount = frozen.length
    }
    const tailContext: MarkdownRenderContext = {
      streaming: true,
      labels: this.labels,
      fileMentions: undefined,
      pathImages: undefined,
      omitHtml: this.omitHtml,
      readOnly: this.readOnly,
      targets: frameTargets,
      footnoteOrder: [...this.frozenFootnoteOrder],
      footnoteCounts: new Map(this.frozenFootnoteCounts),
    }
    const children = [...this.frozenElements]
    for (const element of renderBlocks(tail, tailContext)) {
      if (children.length > 0) children.push('\n')
      children.push(element)
    }
    const section = renderFootnoteSection(tailContext)
    if (section !== null) children.push('\n', section)
    this.lastText = text
    this.lastRendered = children
    return this.lastRendered
  }
}

/**
 * Render untrusted assistant-authored Markdown as semantic React elements.
 * @param props - Markdown source text preserved by the session projection;
 * `streaming` parses incrementally across chunks and highlights fences as
 * they grow (each fence re-tokenizes only appended text; TeX stays literal
 * until the finalize swap so incomplete formulae never flash errors);
 * `labels` forwards localized fence and footnote chrome — pass a
 * reference-stable object (memoized per locale revision), because a new
 * identity discards the streaming render cache mid-message. `fileMentions`
 * links inline-code tokens its resolver recognizes as real files, and
 * `pathImages` rewrites image destinations that are local file paths into
 * displayable URLs its resolver vouches for. Those two vocabularies are the
 * single streaming gate — they apply to settled renders only, because a
 * streaming message's vocabulary is not final and frozen cached elements
 * must not bake in handlers that could go stale. A surrounding
 * `MarkdownDelegateProvider` can delegate ordinary HTTP(S) activation while
 * modified clicks retain native behavior. `variant="compact"` uses secondary
 * text sizing, uniform bold headings, and tight block spacing; the default
 * `body` variant uses the full document typography. `omitHtml` renders raw
 * HTML as nothing instead of literal text, for documents written for HTML
 * renderers, such as package READMEs. `textInteractionSource` marks the
 * existing root as a source for text selection interactions. `readOnly` is
 * for offline viewers. HTTP(S) links can use the host opener. Other links and
 * images render as text without issuing a request, and a single
 * `$` stays literal so prices are not read as formulas (`$$…$$` and `\\(…\\)`
 * still render).
 * The provider's `openFile` enables local Markdown links in settled messages,
 * including `#L24` / `#L24-L30` fragments and `:24` / `:24-30` / `:24:5` suffixes
 * (ranges open at their first line, columns are ignored, and invalid locations
 * open only the file; see the README for URL/path classification).
 * Copying a selection inside the document writes selected formulas as
 * `$…$` / `$$…$$` TeX source.
 * @returns A GFM document with TeX math rendered through KaTeX; raw HTML never
 * renders as markup, and unsafe protocols are disabled. Local links without an opener remain text;
 * absolute HTTP(S) images render directly.
 */
export const MarkdownText = memo(function MarkdownText({
  text, streaming = false, labels, fileMentions, pathImages, variant = 'body', omitHtml = false, textInteractionSource = false, readOnly = false, previewLimit,
}: {
  text: string
  streaming?: boolean
  labels: MarkdownLabels
  fileMentions?: MarkdownFileMentions | undefined
  pathImages?: MarkdownPathImages | undefined
  variant?: 'body' | 'compact'
  omitHtml?: boolean
  textInteractionSource?: boolean
  readOnly?: boolean
  previewLimit?: number
}) {
  const streamRef = useRef<StreamingRenderer | null>(null)
  const streamLabelsRef = useRef<MarkdownLabels>(labels)
  const children = useMemo(() => {
    if (!streaming) {
      streamRef.current = null
      return renderSettled(text, labels, fileMentions, pathImages, omitHtml, readOnly, previewLimit)
    }
    if (streamRef.current === null || streamLabelsRef.current !== labels || streamRef.current.omitHtml !== omitHtml || streamRef.current.readOnly !== readOnly) {
      streamRef.current = new StreamingRenderer(labels, omitHtml, readOnly)
      streamLabelsRef.current = labels
    }
    return streamRef.current.render(text)
  }, [text, streaming, labels, fileMentions, pathImages, omitHtml, readOnly, previewLimit])
  return <div className={clsx(css.markdown, variant === 'compact' && css.compact)}
    data-text-interaction-source={textInteractionSource ? '' : undefined}
    data-markdown-variant={variant === 'compact' ? variant : undefined}
    onCopy={(event) => { copyKatexAsTex(event.nativeEvent, event.currentTarget) }}>{children}</div>
})
