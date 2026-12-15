import { redactText } from '../vendor/tooltrace/index.js'

export function safeToolText(text: string, maxTextLength = 4000): string {
  // ToolTrace handles shell-like credentials; JSON field names retain their quotes.
  const jsonSafe = text.replace(/(["'](?:api[_-]?key|token|secret|password)["']\s*:\s*)(["'])(?:\\.|(?!\2)[^\\])*\2/giu, '$1"[redacted:credential]"')
  return redactText(jsonSafe, { maxTextLength }).text
}
