import { basename, isAbsolute } from 'node:path'
import { checkHead } from './dispatch.ts'

type Scope = '测试' | '类型检查' | '构建' | '检查'

/** 只在命令位置找检查。引号内是一整个参数，正文按行依次跳过，不回扫分隔符。 */
function commandParts(input: string) {
  const parts: string[][] = []
  const delimiters: string[] = []
  let args: string[] = [], word = '', redirect = '', masked = /[\r\n`]|\$\(/u.test(input)
  const finishWord = () => {
    if (!word) return
    if (redirect.startsWith('<<') && redirect !== '<<<') delimiters.push(word.replace(/['"\\]/gu, ''))
    if (!redirect) args.push(word)
    word = redirect = ''
  }
  const finish = () => {
    finishWord()
    if (!args.length) masked = true
    else parts.push(args)
    args = []
    redirect = ''
  }
  const tokens = /'[^']*'?|"(?:[^"\\]|\\[\s\S])*"?|\\[\s\S]|2>&1(?=[ \t]|$)|<<<|<<-?|>>|&&|\|\||[\s\S]/gu
  let match
  while ((match = tokens.exec(input))) {
    const token = match[0]
    if (token === '#' && !word) {
      masked = true
      const end = input.indexOf('\n', tokens.lastIndex)
      if (end < 0) break
      tokens.lastIndex = end
    } else if (token === '2>&1') {
      if (word || tokens.lastIndex !== input.length) masked = true
    } else if (token.startsWith('<') || token.startsWith('>')) {
      masked = true
      if (/^\d+$/u.test(word)) word = ''
      finishWord()
      redirect = token
    } else if (/^[&|;()\n`]/u.test(token)) {
      if (token !== '&&') masked = true
      finish()
      if (token !== '\n') continue
      for (const delimiter of delimiters) {
        while (tokens.lastIndex < input.length) {
          const start = tokens.lastIndex, end = input.indexOf('\n', start)
          tokens.lastIndex = end < 0 ? input.length : end + 1
          if (input.slice(start, end < 0 ? undefined : end).trim() === delimiter) break
        }
      }
      delimiters.length = 0
    } else if (/^\s$/u.test(token)) finishWord()
    else {
      if (/[|;&<>]/u.test(token)) masked = true
      word += token
    }
  }
  finish()
  return { parts, masked }
}

/** 换了目录、允许没有测试，或只列出、只显示配置而不真跑的写法。 */
const excluded = /^(?:--(?:version|help|list|listTests|list-tests|listFiles|listFilesOnly|showConfig|collect-only|collectonly|co|no-run|dry-run|init|clean|if-present|passWithNoTests|prefix|root|cwd|dir|manifest-path)(?:=|$)|-list(?:=|$)|-h$|-C)/u
const filter = /^(?:--(?:grep|project|filter|testNamePattern|testPathPatterns?|test-name-pattern|test-path-pattern|runTestsByPath|selectProjects|package|match|include|exclude|shard|workspace|scope|changed|related|only|test|lib|bin|doc|exact|ignore|deselect|last-failed|lf)(?:=|$)|-(?:t|k|m|p|w|f|g|run|skip|only))/u

function scopeOf(head: string): Scope {
  const name = head.split(' ').at(-1)!
  if (/^(?:type-?check|(?:vue-)?tsc)$/u.test(name)) return '类型检查'
  if (name === 'build') return '构建'
  if (/^(?:--test|test|vitest|jest|pytest)$/u.test(name)) return '测试'
  return '检查'
}

/** 能认出检查就返回，只有整行都符合前台检查语法时才可凭退出状态判通过。 */
export function observedCommand(input: unknown, background = false) {
  if (typeof input !== 'string' || input.length > 20_000) return
  const { parts, masked } = commandParts(input.trim())
  let plain = !masked && !background, excludedRun = false, partial = false, folder: string | undefined
  const checks: string[] = [], scopes = new Set<Scope>()
  /** 参数里的完整路径，照原样留着引号；在不在本项目里由知道项目位置的一方核对。 */
  const paths: string[] = []
  for (const [index, args] of parts.entries()) {
    let i = 0
    if (args[i] === 'cd' || args[i] === 'pushd' || args[i] === 'popd') {
      if (index || args[0] !== 'cd' || args.length !== 2 || /[$`\\~*?]/u.test(args[1]!)) excludedRun = true
      else folder = args[1]!.replace(/['"]/gu, '')
      if (!folder) excludedRun = true
      continue
    }
    while (i < args.length) {
      const arg = args[i]!
      if (/^[A-Za-z_]\w*=/u.test(arg) || arg === 'env' && /^[A-Za-z_]\w*=/u.test(args[i + 1] ?? '')) { i++; continue }
      const wrapper = basename(arg)
      if (!['timeout', 'time', 'command', 'nohup', 'env', '!', '{'].includes(wrapper)) break
      plain = false
      i++
      while (args[i]?.startsWith('-')) {
        if (['-k', '-s', '--kill-after', '--signal'].includes(args[i++]!)) i++
      }
      if (wrapper === 'timeout') i++
    }
    const program = args[i]
    if (!program) { plain = false; continue }
    const words = [basename(program), ...args.slice(i + 1)]
    const command = words.join(' '), head = checkHead(command)
    if (!head) { plain = false; continue }
    checks.push(command)
    scopes.add(scopeOf(head))
    const count = head.split(' ').length
    if (words[count - 1]!.includes(':')) partial = true
    if (isAbsolute(program) || program.split('/').includes('..') || /[$`\\]/u.test(program)) excludedRun = true
    // 指明默认配置的类型检查仍是整套。
    const params = /(?:^| )(?:vue-)?tsc$/u.test(head) ? words.slice(count).join(' ').replace(/(?:^| )(?:-p|--project) tsconfig\.json(?= |$)/u, '').split(' ').filter(Boolean)
      : words.slice(count)
    for (const [n, raw] of params.entries()) {
      const arg = raw.replace(/['"]/gu, '')
      if (arg.startsWith('/')) paths.push(raw)
      if (excluded.test(arg) || arg === '-v' && !/(?:pytest|go test|cargo test)$/u.test(head) ||
          /(?:=|^-[a-z])\/|(?:^|[=/]|^-[a-z])\.\.(?:\/|$)/iu.test(arg) || /[$`\\]/u.test(arg)) excludedRun = true
      if (arg === '--' && n + 1 < params.length || filter.test(arg) ||
        !arg.startsWith('-') && !(n === 0 && arg === 'run' && head.endsWith('vitest'))) partial = true
    }
  }
  if (!checks.length) return
  const scope = scopes.size === 1 ? [...scopes][0]! : '检查'
  return { command: checks.join(' && '), paths, scope, folder, partial, plain, excluded: excludedRun }
}

type Run = NonNullable<ReturnType<typeof observedCommand>>

// 工具提示可能排在日志后面。只认提示行的开头，测试名称、断言和日志里的普通文字不算。
const interrupted = /^(?:<persisted-output>|\[?Request interrupted by user\b|(?:Error: )?(?:Permission (?:to use Bash|denied)|User denied|The user doesn't want to proceed|This tool use was rejected))/iu
const background = /^(?:Error: )?(?:This |The |Shell |Bash )?Command (?:(?:is )?running in background\b|did not complete within [\d. a-z]+ timeout\b|(?:(?:was|has been|is being) )?(?:moved to the background|manually backgrounded|interrupted by user|timed out)\b)/iu
const summary = /^(?:tests?(?: files| suites)?:?\s+\d|test result:|\d+\s+(?:tests?\s+)?(?:passed|failed|skipped|errors?|failures?)\b|(?:fail|failed|errors?|failures?)[ :]+\d|(?:共 *)?\d+ *(?:项|条|个)?(?:测试)?(?:通过|失败)|(?:通过|失败)[：: ]*\d)/iu
const failures = /(?:^|\s)[1-9]\d*\s+(?:tests?\s+)?(?:failed|failures?|errors?)\b|\b(?:fail|failed|errors?|failures?)[ :\t]+[1-9]\d*\b|(?<!\d)[1-9]\d* *(?:项|个|条)?(?:测试)?失败|失败[：: ]*[1-9]/iu

/** 条数只用来否定通过，不能替代前台退出状态。 */
export function observedOutcome(run: Run, output: string, error: boolean): boolean | undefined {
  const exit = Number(/^Exit code (\d+)\b/u.exec(output)?.[1] ?? 0)
  // 被时限或信号中断只说明没跑完。
  if (run.excluded || error && !exit || exit === 124 || exit > 128) return
  let failed = false, empty = false, ran = false, tests = 0, skipped = 0
  for (const raw of output.split(/[\r\n]/u)) {
    // 汇总和工具提示都很短，超长的行只看开头。
    const text = raw.slice(0, 500).trim()
    if (interrupted.test(text) || background.test(text)) return
    const line = text.replace(/^[#ℹ=\s]+/u, '')
    const count = /^(tests|skipped)\s+(\d+)$/iu.exec(line)
    if (count) {
      if (count[1]!.toLowerCase() === 'tests') tests += Number(count[2])
      else skipped += Number(count[2])
    }
    if (summary.test(line) && failures.test(line)) failed = true
    if (/^(?:No (?:test files|tests) (?:found|ran)\b|collected 0 items?\b|running 0 tests?\b|tests?:?\s+(?:no tests|0(?:\s+(?:total|passed)\b|$))|(?:pass|passed) 0$|0 (?:tests? )?passed\b)/iu.test(line) ||
        /^(?:\?|ok)\s.*\[(?:no test files|no tests to run)\]$/u.test(line) ||
        /^(?:Tests?:?\s+)?\d+\s+(?:skipped|pending|todo)\b/iu.test(line) ||
        /^test result: .*\b0 passed;/u.test(line)) empty = true
    if (/^(?:pass [1-9]\d*$|(?:Tests?:?\s+|test result: .*?\s|\d+ skipped[, |]+)?[1-9]\d* passed\b|ok\s+\S+\s+(?:[\d.]+s|\(cached\))$)/iu.test(line)) ran = true
  }
  if (failed) return false
  if (!run.plain) return
  if (exit) return false
  if ((empty || tests > 0 && skipped >= tests) && !ran) return
  return true
}
