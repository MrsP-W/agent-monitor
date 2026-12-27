import { basename, isAbsolute } from 'node:path'
import { checkHead } from './dispatch.ts'

type Scope = '测试' | '类型检查' | '构建' | '检查'

/** 只在命令位置找检查。引号内是一整个参数，正文按行依次跳过，不回扫分隔符。 */
export function commandParts(input: string) {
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

const off = String.raw`(?:=(?!(?:false|none|no|0|report|disable)$).*)?$`
const rewriteFlag = new RegExp(String.raw`^(?:-u|--?(?:bless|overwrite|fix(?:-(?!dry-run)[\w-]+)?|write|apply(?:-unsafe)?|update(?:-(?:golden(?:s|-files)?|snapshots?))?|test-update-snapshots|updateSnapshot|snapshot-update|force-regen|regen-all))` + off, 'u')
// 只有这四种会改文件，report、review 这类只给人看。
const inlineSnapshot = /^--inline-snapshot[= ](?:[\w-]+,)*(?:create|fix|trim|update)(?:,|$)/u
const rewriteEnv = /^(?:(?:\w+_)?UPDATE_(?:SNAP(?:S|SHOTS?)?|GOLDENS?|GOLDEN_FILES|EXPECT(?:ED)?|FIXTURES?|BASELINES?)|(?:SNAPSHOTS?|GOLDENS?|INSTA)_UPDATE|(?:\w+_)?BLESS|APPROVE|REGENERATE)=(?!(?:false|none|no|0)?$)|^(?:TRYBUILD|SNAPSHOTS?)=(?:update|overwrite)$/iu

/** 会顺手改文件的检查：自动修复、更新快照，或脚本名里写着修复、更新、格式化、覆盖、录制、重新生成。只写着 snapshot、golden 的多半只是比对，不算。words 是去掉引号的命令，before 是命令前面设的变量。 */
export function rewrites(words: readonly string[], before: readonly string[] = []) {
  const [program = '', ...params] = words
  const script = ['npm', 'yarn', 'pnpm', 'bun'].includes(basename(program)) && params.find(word => !word.startsWith('-') && word !== 'run' && word !== 'exec')
  return before.some(word => rewriteEnv.test(word)) || params.some((param, i) => rewriteFlag.test(param) || inlineSnapshot.test(param === '--inline-snapshot' ? param + ' ' + params[i + 1] : param)) ||
    !!script && /(?:^|[^a-z])(?:(?:auto)?fix|update|format|(?:over)?write|snap|accept|approve|record|regen(?:erate)?|bless|u)(?![a-z])/u.test(script.replace(/(?<=[a-z])(?=[A-Z])/gu, '-').toLowerCase())
}

/** 后面还要再跟一个值的参数。不带值的可以连写在前面，例如 sudo -nu 谁。 */
const optionValue: Record<string, RegExp> = {
  env: /^(?:-u|--unset|-C|--chdir)$/u, timeout: /^(?:-k|-s|--kill-after|--signal)$/u, time: /^(?:-o|-f|--output|--format)$/u,
  caffeinate: /^-[dimsu]*[tw]$/u, nice: /^(?:-n|--adjustment)$/u, exec: /^-[cl]*a$/u,
  sudo: /^(?:-[ABbEeHiKklNnPSsVv]*[CDghpRrTtUu]|--(?:close-from|chdir|group|host|prompt|chroot|role|command-timeout|type|other-user|user))$/u,
}
const wrappers = new Set(['command', 'nohup', '!', '{', ...Object.keys(optionValue)])

/** 命令前面设的变量和 time、env、caffeinate、sudo 这类套在外面的命令占了几个词。wrapped 表示套了命令，只设变量不算。 */
export function commandPrefix(args: readonly string[]) {
  let count = 0, wrapped = false
  while (count < args.length) {
    const arg = args[count]!
    if (/^[A-Za-z_]\w*=/u.test(arg) || arg === 'env' && /^[A-Za-z_]\w*=/u.test(args[count + 1] ?? '')) { count++; continue }
    const wrapper = basename(arg)
    if (!wrappers.has(wrapper) || wrapper === 'command' && /^-[vV]/u.test(args[count + 1] ?? '')) break
    wrapped = true
    count++
    for (; args[count]?.startsWith('-'); count++) if (optionValue[wrapper]?.test(args[count]!)) count++
    if (wrapper === 'timeout') count++
  }
  return { count, wrapped }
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
    if (args[0] === 'cd' || args[0] === 'pushd' || args[0] === 'popd') {
      if (index || args[0] !== 'cd' || args.length !== 2 || /[$`\\~*?]/u.test(args[1]!)) excludedRun = true
      else folder = args[1]!.replace(/['"]/gu, '')
      if (!folder) excludedRun = true
      continue
    }
    const prefix = commandPrefix(args), i = prefix.count
    if (prefix.wrapped) plain = false
    const program = args[i]
    if (!program) { plain = false; continue }
    const words = [basename(program), ...args.slice(i + 1)]
    const command = words.join(' '), head = checkHead(command)
    if (!head) { plain = false; continue }
    checks.push(command)
    scopes.add(scopeOf(head))
    if (rewrites(words.map(word => word.replace(/['"]/gu, '')), args.slice(0, i).map(word => word.replace(/['"]/gu, '')))) excludedRun = true
    if (args.slice(0, i).some(word => /^(?:-C|--ch(?:dir|root)|-[ABbEeHiKklNnPSsVv]*[DR])/u.test(word))) excludedRun = true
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
const summary = /^(?:tests?(?: files| suites)?:?\s+\d|test result:|\d+\s+(?:tests?\s+)?(?:passed|passing|completed|failed|failing|skipped|errors?|failures?)\b|(?:fail|failed|errors?|failures?)[ :]+\d|(?:共 *)?\d+ *(?:项|条|个)?(?:测试)?(?:通过|失败)|(?:通过|失败)[：: ]*\d)/iu
const failures = /(?:^|\s)[1-9]\d*\s+(?:tests?\s+)?(?:failed|failing|failures?|errors?)\b|\b(?:fail|failed|errors?|failures?)[ :\t]+[1-9]\d*\b|(?<!\d)[1-9]\d* *(?:项|个|条)?(?:测试)?失败|失败[：: ]*[1-9]/iu

/** 没让跑、被时限或信号中断的，说明不了过没过。 */
export function cutShort(output: string) {
  const exit = Number(/^Exit code (\d+)\b/u.exec(output)?.[1] ?? 0)
  return exit === 124 || exit > 128 || interrupted.test(output) || background.test(output)
}

/** 条数只用来否定通过，不能替代前台退出状态。 */
export function observedOutcome(run: Run, output: string, error: boolean): boolean | undefined {
  const exit = Number(/^Exit code (\d+)\b/u.exec(output)?.[1] ?? 0)
  // 被时限或信号中断只说明没跑完。
  if (run.excluded || error && !exit || exit === 124 || exit > 128) return
  let failed = false, empty = false, ran = false, tests = 0, skipped = 0, done = 0, left = 0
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
    // 「跑完 12 条」里可能有跳过的，甚至全是跳过的。
    done += Number(/^(?:ran )?(\d+) tests?(?: completed\b| in\b|$)/iu.exec(line)?.[1] ?? /^ran (\d+) tests?\b/iu.exec(line)?.[1] ?? 0)
    if (!count) left += Number(/\b(\d+) (?:skipped|pending|todo)\b|\bskipped=(\d+)/iu.exec(line)?.slice(1).find(Boolean) ?? 0)
    if (/^(?:No (?:test files|tests) (?:found|ran|to run)\b|collected 0 items?\b|running 0 tests?\b|ran 0 tests?\b|tests?:?\s+(?:no tests|0(?:\s+(?:total|passed|passing)\b|$))|(?:pass|passed) 0$|0 (?:tests? )?(?:passed|passing)\b|0 tests? completed\b)/iu.test(line) ||
        /^(?:\?|ok)\s.*\[(?:no test files|no tests to run)\]$/u.test(line) ||
        /^(?:Tests?:?\s+)?\d+\s+(?:skipped|pending|todo)\b/iu.test(line) ||
        /^test result: .*\b0 passed;/u.test(line)) empty = true
    if (/^(?:pass [1-9]\d*$|(?:Tests?:?\s+(?:\d+ (?:skipped|todo|pending)[, |]+)*|test result: .*?\s|\d+ skipped[, |]+)?[1-9]\d* (?:tests? )?(?:passed|passing)\b|ok\s+\S+\s+(?:[\d.]+s|\(cached\))$)/iu.test(line)) ran = true
  }
  if (failed) return false
  if (!run.plain) return
  if (exit) return false
  if (done > left) ran = true
  if ((empty || tests > 0 && skipped >= tests || done > 0) && !ran) return
  return true
}
