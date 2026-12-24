import { redactText } from '../vendor/tooltrace/index.js'

const HIDDEN = '[redacted:credential]'
/** 引号里的一整段；JSON 套在另一层文字里时，引号前有反斜杠。引号留着，JSON 仍读得出来。 */
const quoted = String.raw`"[^"\\]*(?:\\[\s\S][^"\\]*)*"?|'[^'\\]*(?:\\[\s\S][^'\\]*)*'?|\\(?:"[^"\\]*(?:\\")?|'[^'\\]*(?:\\')?)`
const separator = String.raw`\\?["']?[ \t]*[:=：][ \t]*`
/** ToolTrace 只认单独写的 token=、api_key= 和少数几种开头，其余在这里先去掉。每条都只从一处往后找一遍，长文字不会卡住。 */
const credentials: readonly [RegExp, string | ((...parts: string[]) => string)][] = [
  [new RegExp(String.raw`(?<![\w-])(authorization${separator}\\?["']?(?:bearer|basic|token)[ \t]+)[^\s,;"'\\]+`, 'giu'), '$1' + HIDDEN],
  [/(?<![\w-])(bearer[ \t]+)(?:(?=[a-z._~+/=-]*\d)[\w.~+/=-]{8,}|[\w.~+/=-]{20,})/giu, '$1' + HIDDEN],
  // 密码里可能有斜杠、问号；冒号后面是数字加斜杠的是端口，不算。
  [/(?<![a-z\d+.-])([a-z][a-z\d+.-]*:\/\/)[^\s/:?#@"'<>[\]]*:(?:[^\s/?#"'<>]*|(?!\d+[/?#])[^\s"'<>]{0,300})@/giu, `$1${HIDDEN}@`],
  [/(?<![A-Za-z\d])(?:AIza[\w-]{10,}|(?:gh[pousr]_|github_pat_)\w{6,})/gu, '[redacted:token]'],
  [new RegExp(String.raw`(?<![\w-])([\w-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|secret[_-]?key|token|secret|password|passwd|(?<=[_-])pwd)${separator})(${quoted}|(?:[^\s,;"'\\]|\\(?!["'nrt]))+)`, 'giu'),
    (_, name, value) => name + (/^\\?["']/u.exec(value!)?.[0] ?? '') + HIDDEN + (/^\\?["']/u.exec(value!)?.[0] ?? '')],
]

export function safeToolText(text: string, maxTextLength = 4000): string {
  const safe = credentials.reduce((value, [pattern, hidden]) => value.replace(pattern, hidden as string), text)
  return redactText(safe, { maxTextLength }).text
}
