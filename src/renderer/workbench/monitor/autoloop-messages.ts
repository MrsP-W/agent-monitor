import type { AutoloopCard, MonitorMessage, MonitorSession } from './model.ts'

/** A question an agent wrote in its receipt, as it appears in the live output. */
export interface AutoloopAsk { title: string; text: string; options: string[]; recommend: number | null }

const RECEIPT = /```agent-autoloop[ \t]*\r?\n([\s\S]*?)```/gu

/** 解析最后一个回执。明确的空提问列表会清除之前的待办。 */
function parseReceipt(said: string): { asks: AutoloopAsk[]; raw: string; rest: string } | undefined {
  if (!said.includes('```agent-autoloop')) return undefined
  const block = [...said.matchAll(RECEIPT)].at(-1)
  if (!block) return undefined
  let receipt: unknown
  try { receipt = JSON.parse(block[1] ?? '') } catch { return undefined }
  const list = receipt && typeof receipt === 'object' ? (receipt as { ask?: unknown }).ask : undefined
  if (!Array.isArray(list)) return undefined
  const asks = list.flatMap((item): AutoloopAsk[] => {
    if (!item || typeof item !== 'object') return []
    const { title, text, options, recommend } = item as Record<string, unknown>
    if (typeof title !== 'string' || typeof text !== 'string' || !Array.isArray(options) || !options.length || !options.every(option => typeof option === 'string')) return []
    return [{ title, text, options: options as string[],
      recommend: typeof recommend === 'number' && Number.isInteger(recommend) && recommend >= 0 && recommend < options.length ? recommend : null }]
  })
  return { asks: asks.length === list.length ? asks : [], raw: block[0], rest: (said.slice(0, block.index) + said.slice(block.index + block[0].length)).trim() }
}

export function parseAutoloopAsks(said: string) {
  const receipt = parseReceipt(said)
  return receipt?.asks.length ? receipt : undefined
}

/** Strip machine-readable receipts from the transcript while keeping the assistant's words. */
export function outputBody(message: MonitorMessage): string {
  const receipt = message.role === 'assistant' && parseReceipt(message.text)
  if (!receipt) return message.text
  return [receipt.rest, ...receipt.asks.map(ask => [ask.title, ask.text].filter(Boolean).join(' · '))].filter(Boolean).join('\n\n')
}

/** 首行的明确空值也会结束之前的待办。 */
export function waitingDeclaration(said: string): boolean | undefined {
  const first = said.trimStart().split('\n', 1)[0]?.replace(/^[#>*\s]+/u, '').replace(/\*\*/gu, '').trim()
  const match = /^待你处理(?:\s*[：:]\s*|\s+|$)(.*)$/u.exec(first ?? '')
  if (!match) return undefined
  return !/^(?:无|没有|暂无|无待办|没有待办|暂无待办|none|null|n\/a)[。.!！\s]*$/iu.test(match[1] ?? '')
}

export function matchingAutoloopCards<T extends AutoloopCard>(ask: AutoloopAsk, cards: readonly T[], askedAt: number | null): T[] {
  if (askedAt === null) return []
  return cards.filter(card => card.createdAt !== null && card.createdAt >= askedAt - 120_000 && card.createdAt <= askedAt + 600_000
    && card.kind === 'ask' && card.title === ask.title && card.text === ask.text
    && card.options.length === ask.options.length && card.options.every((option, index) => option === ask.options[index]))
}

export function matchAutoloopCard<T extends AutoloopCard>(ask: AutoloopAsk, cards: readonly T[], askedAt: number | null): T | 'ambiguous' | undefined {
  const matches = matchingAutoloopCards(ask, cards, askedAt)
  return matches.length > 1 ? 'ambiguous' : matches[0]
}

/** 返回新待办、明确清空（null）或无关消息（undefined）。 */
export function decisionUpdate(message: MonitorMessage): MonitorMessage | null | undefined {
  if (message.role === 'user') return null
  if (message.role !== 'assistant') return undefined
  const receipt = parseReceipt(message.text)
  if (receipt) return receipt.asks.length ? message : null
  const declaration = waitingDeclaration(message.text)
  if (declaration !== undefined) return declaration ? message : null
  return /[？?]$/u.test(message.text.trimEnd()) ? message : undefined
}

export function decisionMessage(previous: MonitorMessage | undefined, message: MonitorMessage): MonitorMessage | undefined {
  const update = decisionUpdate(message)
  if (update !== undefined) return update ?? undefined
  if (message.role === 'assistant' && previous && !parseAutoloopAsks(previous.text) && !waitingDeclaration(previous.text)) return undefined
  return previous
}

/** Human decisions survive a failed tool when the assistant subsequently ends its turn with a question. */
export function waitingQuestion(session: MonitorSession, message: MonitorMessage) {
  if ((session.agent === 'codex' && session.surface === 'exec') || session.hubDispatched || parseAutoloopAsks(message.text)) return false
  const declaration = waitingDeclaration(message.text)
  if (declaration !== undefined) return declaration
  if (session.nonInteractive) return false
  const ended = session.agent === 'antigravity' ? session.status === 'done' :
    session.openTurnStart === undefined && (session.status === 'done' || session.agent === 'claude')
  return ended && /[？?]$/u.test(message.text.trimEnd())
}
