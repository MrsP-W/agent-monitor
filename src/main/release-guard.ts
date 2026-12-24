import { basename, dirname, join, normalize } from 'node:path'
import { checkHead, classifyCommand } from './dispatch.ts'

/**
 * 助手动手前，看这条命令是不是在绕过上线清单。registered 是他点头才能做的上线、退回步骤，直接拒绝；
 * publish 是常见的发布写法，转成「允许这一次」问他。换个写法、写进别的文件再跑，认不全，界面和说明里要写明。
 */
export const releaseDenied = '这是上线或退回的步骤，要由总指挥在群顶部那一条里看过清单、点了同意，监控台来做。不要自己执行，也不要换个写法再试。'

/** observed-command.ts 里拆命令的那个：按 && ; | 换行分段，引号留在原处，跳过注释和写进文件的正文。 */
export type Split = (command: string) => { parts: string[][] }

const bare = (word: string) => word.replace(/\\([\s\S])|["']/gu, '$1')
const shells = new Set(['sh', 'bash', 'zsh', 'dash'])
const managers = new Set(['npm', 'pnpm', 'yarn', 'bun'])
const runners = new Set(['npx', 'pnpx', 'bunx', 'uvx'])
/** 放在命令前面的外壳，和它自己带值的参数。 */
const wrappers: Record<string, RegExp> = { env: /^-[uC]$/u, sudo: /^-[ugpCh]$/u, command: /^$/u, exec: /^-a$/u, nohup: /^$/u, time: /^$/u, caffeinate: /^-[tw]$/u, nice: /^-n$/u, timeout: /^(?:-[ks]|--signal|--kill-after)$/u, xargs: /^-[nIPLsdE]$/u }
const keyword = /^(?:!|\{|if|then|elif|else|while|until|do)$/u
/** 包管理器、npx、node 和 shell 自己带值的参数；写成 --名字=值 的只占一个词，不用列。 */
const shellValue = /^(?:[-+][a-z]*[oO]|--(?:rcfile|init-file))$/iu
const values: Record<string, RegExp> = {
  npm: /^(?:-[Cw]|--(?:prefix|workspace|loglevel|registry|userconfig|cache))$/u, pnpm: /^(?:-[CF]|--(?:dir|filter|filter-prod|reporter|loglevel|registry|workspace-concurrency))$/u,
  yarn: /^--(?:cwd|registry|cache-folder)$/u, bun: /^(?:-F|--(?:cwd|filter|config))$/u, npx: /^(?:-[pw]|--(?:package|workspace))$/u, bunx: /^(?:-p|--package)$/u,
  node: /^(?:-[rCep]|--(?:require|import|loader|experimental-loader|conditions|env-file|eval|print))$/u, tsx: /^(?:-[rCep]|--(?:require|import|tsconfig|env-file|eval|print))$/u, deno: /^(?:-c|--(?:config|import-map|env-file))$/u,
  ruby: /^-[CIre]$/u, php: /^-[cdr]$/u, sh: shellValue, bash: shellValue, zsh: shellValue, dash: shellValue,
}
const python = /^python[\d.]*$/u
const interpreter = (name: string) => python.test(name) || ['node', 'tsx', 'deno', 'ruby', 'php'].includes(name)
/** 从 at 起跳过参数和参数自己的值，返回第一个不是参数的在哪。 */
function skip(words: readonly string[], at: number, name: string) {
  const value = python.test(name) ? /^-[cWX]$/u : values[name]
  while (/^[-+]./u.test(words[at] ?? '')) at += value?.test(words[at]!) ? 2 : 1
  return at
}

const tooLong = 20_000
interface Reading { split: Split; limit: number; /** 有太长没看的。 */ long?: true; /** 在括号、另起的 shell 前后各放一个记号：里面换的文件夹，出来就不算了。 */ marks?: true }
const opened = '\x02', closed = '\x03'
/** 单独一层里执行的。 */
const inside = (parts: string[][], { marks }: Pick<Reading, 'marks'>) => marks && parts.length ? [[opened], ...parts, [closed]] : parts
/** 没加引号的括号换成记号，注释里的不动。 */
const layered = (text: string) => text.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|(?<![^\s;&|(])#[^\n]*|[()]/gu, part => part === '(' ? `;${opened};` : part === ')' ? `;${closed};` : part)
/** 没给脚本、也没写 -c 的 shell：它执行的是喂进去的内容。 */
const hungry = (words: readonly string[]) => { const name = basename(words[0] ?? ''); return shells.has(name) && !words.some(word => /^-[a-z]*c$/u.test(word) || word === '--version') && skip(words, 1, name) >= words.length }

/** 引号里带空白的、注释，换成一样长的占位，剩下的才是 shell 会认的符号；去掉的引号留 \x01 占位。 */
const masked = (text: string) => text.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|(?<![^\s;&|(])#[^\n]*/gu, part =>
  part[0] === '\\' ? part : part[0] === '#' || /\s/u.test(part) ? '_'.repeat(part.length) : '\x01' + part.slice(1, -1) + '\x01')

/** 命令里的多行正文：喂给 shell 的要执行，拿出来接着看；写进文件、交给别的程序的不看。text 是去掉正文以后的命令。 */
function fed(command: string, { split }: Reading) {
  const inner: string[] = [], parts: string[][] = [], lost = new Set<string>()
  let text = '', rest = command
  for (;;) {
    const shown = masked(rest), first = /(?<!<)<<(?!<)/u.exec(shown), end = first ? shown.indexOf('\n', first.index) : -1
    if (!first || end < 0) { text += rest; break }
    const start = shown.lastIndexOf('\n', first.index) + 1, marks = [...shown.slice(start, end).matchAll(/(?<!<)<<-?[ \t]*\\?([^\s;&|<>()`]+)/gu)]
    let line = rest.slice(start, end), next = end + 1, body = ''
    for (const mark of marks.toReversed()) line = line.slice(0, mark.index) + ' ' + line.slice(mark.index + mark[0].length)
    for (const mark of marks) {
      const word = mark[1]!.replaceAll('\x01', ''), from = next
      let ended = false
      for (let at = next; at < rest.length && !lost.has(word);) {
        const stop = rest.indexOf('\n', at), one = rest.slice(at, stop < 0 ? undefined : stop)
        at = stop < 0 ? rest.length : stop + 1
        if (one.trim() === word) { body += rest.slice(from, at - one.length - (stop < 0 ? 0 : 1)); next = at; ended = true; break }
      }
      if (!ended) lost.add(word)
    }
    // 没认出起止符的，把这两个尖括号去掉，免得后面的命令被当成正文跳过。
    text += rest.slice(0, start) + (marks.length ? line : line.replaceAll('<<', '  ')) + '\n'
    rest = rest.slice(next)
    for (const raw of split(line).parts) {
      const words = unwrap(raw).words, host = basename(words[0] ?? '') === 'ssh' ? sshHost(words) : 0
      if (hungry(words)) inner.push(body)
      else if (host && (words.length === host + 1 || hungry(words.slice(host + 1)))) parts.push([...words.slice(0, host + 1), body])
    }
  }
  const shown = masked(text)
  for (const match of shown.matchAll(/(?:^|[\s;&|(/])((?:ba|z|da)?sh)(?:[ \t]+[-+]\S+)*[ \t]*(<<<|<(?!<))[ \t]*([^\s;&|<>()]+)/gu)) {
    const at = match.index + match[0].length, word = bare(text.slice(at - match[3]!.length, at))
    if (match[2] === '<') parts.push([match[1]!, word])
    else inner.push(word)
  }
  return { text, inner, parts }
}

/** 去掉放在前面的环境变量和外壳。env -S 后面是一整条命令，放在 text 里。 */
function unwrap(raw: readonly string[]): { words: string[]; text?: string } {
  let i = 0
  for (; i < raw.length; i++) {
    const word = bare(raw[i]!), name = basename(word)
    if (/^[A-Za-z_]\w*=/u.test(word) || keyword.test(word)) continue
    if (!Object.hasOwn(wrappers, name)) break
    while (raw[i + 1]?.startsWith('-')) {
      const option = raw[++i]!
      if (name === 'env' && /^(?:-S|--split-string)/u.test(option)) return { words: [], text: [option.replace(/^(?:-S|--split-string=?)/u, ''), ...raw.slice(i + 1)].map(bare).join(' ') }
      if (wrappers[name]!.test(option)) i++
    }
    if (name === 'timeout') i++
  }
  return { words: raw.slice(i).map(bare) }
}

/** 拆成一条条真正执行的命令，去掉引号、环境变量和外壳；bash -c、eval、喂给 shell 的正文和引号里 $( ) 包着的接着拆。depth 防止一层套一层没完。 */
function flat(command: string, reading: Reading, depth = 0): string[][] {
  if (depth > 4) return []
  const { text, inner, parts } = fed(command, reading)
  if (text.length > reading.limit) { reading.long = true; return [] }
  let before: string[] = []
  // 没加引号的 $( ) 会被从中间断开，后面的参数就丢了，先给它加上。
  const whole = text.replace(/\\[\s\S]|'[^']*'|"(?:[^"\\]|\\[\s\S])*"|\$\([^()"']*\)|`[^`"']*`/gu, part => /^[$`]/u.test(part) ? `"${part}"` : part)
  const found = reading.split(reading.marks ? layered(whole) : whole).parts.flatMap(raw => {
    if (raw[0] === opened || raw[0] === closed) return [raw]
    const wrapped = raw.flatMap(word => word.startsWith("'") ? [] : [...word.matchAll(/\$\(([^()]*)\)|`([^`]*)`/gu)].flatMap(match => inside(flat(match[1] ?? match[2]!, reading, depth + 1), reading)))
    const { words, text } = unwrap(raw), source = basename(before[0] ?? ''), given = before.slice(1)
    before = words
    if (text !== undefined) return [...wrapped, ...flat(text, reading, depth + 1)]
    if (!words.length) return wrapped
    // 前一条把脚本或命令送过来执行：cat a.sh | sh、echo "…" | sh。
    const piped = !hungry(words) ? [] : /^(?:echo|printf)$/u.test(source) ? flat(given.join(' ').replaceAll('\\n', '\n'), reading, depth + 1)
      : /^(?:cat|ls)$/u.test(source) ? positional(given).map(file => ['sh', file]) : []
    return [...wrapped, ...piped, ...resolve(words, reading, depth)]
  })
  return [...found, ...parts, ...inner.flatMap(body => inside(flat(body, reading, depth + 1), reading))]
}

/** 只是帮着起程序的，换成它起的那个。 */
function resolve(words: string[], reading: Reading, depth: number): string[][] {
  const name = basename(words[0] ?? '')
  if (depth > 4 || !words.length) return []
  if (name === 'eval') return flat(words.slice(1).join(' '), reading, depth + 1)
  if (shells.has(name)) {
    const at = words.findIndex((word, n) => n > 0 && /^-[a-z]*c$/u.test(word))
    if (at > 0) return inside(flat(words[at + 1] ?? '', reading, depth + 1), reading)
  }
  if (name === 'find') {
    const at = words.findIndex(word => /^-(?:exec|ok)(?:dir)?$/u.test(word)), end = words.findIndex((word, n) => n > at && /^[;+]$/u.test(word))
    const file = words[words.findIndex(word => /^-i?(?:name|path|wholename)$/u.test(word)) + 1]!
    return at < 0 ? [words] : [words.slice(0, at), ...resolve(words.slice(at + 1, end < 0 ? undefined : end).map(word => word === '{}' ? file : word), reading, depth + 1)]
  }
  if (managers.has(name)) words = plainly(words, name)
  const second = words[1] ?? ''
  let at = runners.has(name) ? 1 : (managers.has(name) && /^(?:exec|dlx|x)$/u.test(second)) || (['uv', 'poetry', 'pipx'].includes(name) && second === 'run') || (name === 'bundle' && second === 'exec') || (python.test(name) && second === '-m') ? 2 : 0
  if (!at) return [words]
  at = skip(words, at, runners.has(name) || managers.has(name) ? 'npx' : name)
  const rest = words.slice(at)
  return rest.length ? resolve([rest[0]!.replace(/(?<=.)@[^/]*$/u, ''), ...rest.slice(1)], reading, depth + 1) : [words]
}

/** 去掉包管理器自己的参数和指定子项目的写法，留下「程序 脚本名 …」。只试不做的那个参数留着。 */
function plainly(words: readonly string[], name: string): string[] {
  const at = skip(words, 1, name), rest = words.slice(at), dry = words.slice(1, at).filter(word => dryRun.test(word))
  if (name === 'yarn' && rest[0] === 'workspace') return plainly([words[0]!, ...rest.slice(2)], name)
  const run = /^run(?:-script)?$/u.test(rest[0] ?? '')
  return [words[0]!, ...(run ? [rest[0]!, ...rest.slice(skip(rest, 1, name))] : rest), ...dry]
}
export const dryRun = /^--dry-?run(?:=|$)/u

interface Shape { words: string[]; /** 是跑一个脚本文件，words 第一项是文件。 */ script?: true }
/** 比较用的样子：pnpm x、npm run x 是同一件事，sh a.sh 和 ./a.sh、--to=x 和 --to x 也是。只查写得对不对、不真跑的为空。 */
function shape([program = '', ...args]: readonly string[]): Shape | undefined {
  const name = basename(program), same = (words: readonly string[]) => words.flatMap(word => (/^--[\w-]+=/u.test(word) ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : [word]).map(one => one.replace(/^(?:\.\/|\$PWD\/|\$\{PWD\}\/|\$\(pwd\)\/)+/u, '')))
  if (managers.has(name)) {
    const rest = /^run(?:-script)?$/u.test(args[0] ?? '') ? args.slice(1) : args
    return name === 'bun' && /\.[cm]?[jt]sx?$/u.test(rest[0] ?? '') ? { words: same(rest), script: true } : { words: ['npm', ...same(rest)] }
  }
  if (shells.has(name) || interpreter(name) || name === 'source' || name === '.') {
    const own = name === 'deno' && args[0] === 'run' ? args.slice(1) : args, at = skip(own, 0, name)
    if (own.slice(0, at).some(arg => shells.has(name) ? /^-[a-z]*n[a-z]*$/u.test(arg) : /^(?:--check|--test|--syntax-check)$/u.test(arg) || (name !== 'node' ? name === 'ruby' && arg === '-c' : arg === '-c'))) return
    return at < own.length ? { words: same(own.slice(at)), script: true } : { words: [name, ...own] }
  }
  const words = same([program, ...args])
  return /^(?!\/).*\/|\.(?:sh|bash|zsh|command|[cm]?[jt]s|py|rb|php)$/u.test(program) ? { words, script: true } : { words }
}

const plainNames = new Set(['cd', 'pushd', 'popd', 'echo', 'printf', 'export', 'set', 'unset', 'umask', 'mkdir', 'rm', 'cp', 'mv', 'ln', 'touch', 'chmod', 'sleep', 'true', 'test', '[', 'tar', 'zip', 'unzip', 'gzip', 'fi', 'done'])
const builders = new Set(['npm', 'make', 'gmake', 'just', 'task', 'rake', 'cargo', 'go', 'docker', 'podman', 'vite', 'next', 'nuxt', 'astro', 'webpack', 'rollup', 'esbuild', 'turbo', 'nx', 'parcel', 'gatsby', 'eleventy', 'hugo', 'jekyll', 'hexo', 'mkdocs', 'docusaurus', 'gradle', 'gradlew', 'mvn', 'mvnw', 'dotnet', 'swift', 'xcodebuild', 'cmake', 'ninja', 'pip', 'pip3', 'uv', 'poetry', 'bundle', 'gem', 'composer', 'brew'])
const everyday = 'build|compile|bundle|package|test|check|lint|type-?check|install|ci|clean|generate'
const everydayTask = new RegExp(`^(?:${everyday})(?:[.:_-]|$)`, 'u'), everydayFile = new RegExp(`^(?:${everyday})(?:\\.\\w+)?$`, 'u')
/** 上线步骤里顺带的平常一步：查看、安装、构建、测试。单独跑它们不算上线。脚本文件要整个名字就叫构建、测试，build-and-upload.sh 不算。 */
function ordinary(words: readonly string[]) {
  const text = words.join(' '), one = shape(words), name = basename(one?.words[0] ?? '')
  if (one?.script) return everydayFile.test(name)
  const tasks = builders.has(name) ? one!.words.slice(1, 3) : []
  if (tasks.some(word => /upload|deploy|publish|release|push|ship|sync|上线|发布|部署/iu.test(word))) return false
  return plainNames.has(name) || checkHead(text) !== undefined || classifyCommand(text) !== 'command' || (name === 'git' && !published(words)) || tasks.some(word => everydayTask.test(word))
}

/** 只有登记的那几个字对得上才算；后面多带参数也算。moved 是前面换过文件夹，这时只比文件名。near 是同一个脚本、参数对不上，认不准。 */
function compare(part: readonly string[], step: Shape | undefined, moved: boolean): 'same' | 'near' | undefined {
  const mine = shape(part)?.words
  if (!mine || !step?.words.length) return
  const is = (own: string | undefined, word: string, i: number) => own !== undefined && (own === word || (/^[/~$]/u.test(own) && own.endsWith('/' + word)) || (moved && i === 0 && word.includes('/') && basename(own) === basename(word)))
  const [file, ...args] = step.words
  if (!step.script) {
    // 登记的只有程序名（make、vercel）时，带别的参数就是另一件事。
    return (args.length || mine.length === 1) && step.words.every((word, i) => is(mine[i], word, i)) ? 'same' : undefined
  }
  if (!is(mine[0], file!, 0)) return
  let i = 0
  for (const word of mine.slice(1)) if (i < args.length && is(word, args[i]!, 1)) i++
  if (i === args.length) return 'same'
  // 第一个词就不一样，是同一个脚本里的另一件事，比如 site.mjs build。
  return mine[1] !== undefined && !mine[1].startsWith('-') && !args[0]!.startsWith('-') ? undefined : 'near'
}

const remote = /^(?:[\w.-]+:\/\/|(?:[\w.${}-]+@)?[\w.${}-]+:)/u
const positional = (args: readonly string[]) => args.filter(arg => !arg.startsWith('-'))
const sends = (args: readonly string[], to: RegExp) => to.test(positional(args).at(-1) ?? '')
/** 名字就叫发布的脚本、任务。测试它的文件不算。 */
const named = (word: string | undefined) => word !== undefined && /^(?:deploy|publish|release|rollback|ship|上线|发布|部署|退回|回滚)(?:[.:_-]|$)/iu.test(basename(word)) && !/[.](?:test|spec)[.]/iu.test(word)

/** 直接写在命令开头就认得出的发布命令，写成「程序 子命令」，带着的参数另看。 */
const publishing = [
  /^gh (?:release (?:create|upload|edit)|workflow run|pr merge)\b/u, /^glab (?:release create|mr merge)\b/u,
  /^(?:npm|pnpm|yarn|bun|lerna|changeset|cargo|poetry|uv|flit|hatch|vsce|ovsx|jsr|deno) (?:npm )?publish\b/u, /^(?:semantic-release|release-it|np)\b(?!-)/u,
  /^twine upload\b/u, /^(?:gem|helm) push\b/u, /^mvnw? .*\bdeploy\b/u, /^gradlew? .*\bpublish/u, /^dotnet nuget push\b/u, /^pod trunk push\b/u,
  /^(?:docker|podman) (?:image |compose )?push\b/u, /^(?:docker|podman) (?:buildx )?build\b.* --push\b/u, /^(?:sftp|lftp|ftp)\b/u,
  /^aws (?:lambda update-function-code|ecs update-service|cloudfront create-invalidation|cloudformation deploy|deploy create-deployment|amplify start-deployment)\b/u, /^gcloud (?:\S+ ){1,3}deploy\b/u, /^az (?:\S+ ){1,3}(?:up|deploy|deployment)\b/u,
  /^(?:coscli|coscmd|qshell) (?:cp|sync|upload|fput|rput|qupload)\b/u,
  /^(?:netlify|ntl|eb|sls|serverless|sam|cdk|convex|firebase|fly|flyctl|railway|deployctl|cap|pm2|wrangler|supabase|edgeone|tcb|cloudbase)\b.* (?:deploy|publish)\b/u,
  /^railway (?:up|redeploy)\b/u, /^surge\b/u, /^gh-pages\b/u, /^heroku container:(?:push|release)\b/u, /^supabase db push\b/u, /^amplify (?:publish|push)\b/u,
  /^kubectl (?:apply|replace|set|rollout (?:restart|undo))\b/u, /^helm (?:install|upgrade|rollback)\b/u, /^(?:terraform|tofu) apply\b/u, /^pulumi up\b/u, /^ansible-playbook\b/u,
  /^hexo (?:d|deploy)\b/u, /^hexo (?:g|generate)\b.* (?:-d|--deploy)\b/u, /^mkdocs gh-deploy\b/u, /^docusaurus deploy\b/u, /^gcloud builds submit\b/u, /^aws (?:.* )?s3api put-object\b/u,
  /^eas (?:submit|update)\b/u, /^expo publish\b/u, /^miniprogram-ci upload\b/u,
]
const sshValue = /^-[BbcDEeFIiJLlmOopQRSWw]$/u
/** ssh 要登录的那台写在第几个词。 */
function sshHost(words: readonly string[]) {
  let i = 1
  while (words[i]?.startsWith('-')) i += sshValue.test(words[i]!) ? 2 : 1
  return i
}
const local = /^(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|\[::1\])(?:[:/]|$)/iu

/** 是不是在往外发。认得这个程序、但这样用不往外发的返回 false。 */
function published(words: readonly string[]): boolean {
  const name = basename(words[0] ?? ''), args = words.slice(1)
  // --version 后面常跟着要发的版本，只有单独写它才是看版本；rsync 的 -h 是把大小写得易读。
  if (args.some(arg => dryRun.test(arg) || arg === '--help' || (arg === '-h' && name !== 'rsync')) || (args.at(-1) === '--version' && !positional(args).length)) return false
  if (name === 'git') {
    let i = 0
    while (args[i]?.startsWith('-')) i += /^(?:-[Cc]|--git-dir|--work-tree)$/u.test(args[i]!) ? 2 : 1
    return args[i] === 'push' ? !args.includes('-n') : (args[i] === 'subtree' || args[i] === 'lfs') && args[i + 1] === 'push'
  }
  if (name === 'curl') return args.some((arg, i) => /^(?:-[sSfkLvign#]*T|--upload-file)/u.test(arg) || (/^(?:-[sSfkLvign#]*F|--form)/u.test(arg) && (arg + ' ' + (args[i + 1] ?? '')).includes('=@'))) && !args.some(arg => local.test(arg))
  if (name === 'rsync' || name === 'scp') return sends(args, remote)
  if (name === 'rclone') return /^(?:copy|sync|move|copyto|moveto)$/u.test(positional(args)[0] ?? '') && sends(args, remote)
  if (name === 'aws' && /\bs3 (?:cp|sync|mv)\b/u.test(args.join(' '))) return sends(args, /^s3:/u)
  if (name === 'gsutil' || name === 'gcloud' && args[0] === 'storage') return sends(args, /^gs:/u)
  if (/^ossutil/u.test(name)) return sends(args, /^oss:/u)
  if (name === 'vercel' || name === 'vc') return /^(?:deploy|promote|rollback|redeploy|alias)$/u.test(positional(args)[0] ?? 'deploy') || args.includes('--prod')
  if (managers.has(name)) {
    const [first, second] = positional(args)
    if (named(first === 'run' || first === 'run-script' ? second : first)) return true
  }
  if (['make', 'gmake', 'just', 'task', 'rake'].includes(name)) return positional(args).some(named)
  const file = shape(words)
  if (!file) return false
  if (file.script) return named(file.words[0])
  // 只带路径或后缀的才是脚本：./deploy.sh 算，光一个 release 认不准。
  if (/[/.]/u.test(words[0]!) && named(words[0])) return true
  // 参数可能写在子命令前面（pnpm -r publish），去掉再认一遍。
  const text = [name, ...args].join(' '), short = text.replace(/^(\S+)(?: -\S+)+/u, '$1')
  return publishing.some(pattern => pattern.test(text) || pattern.test(short))
}

/** 登录到服务器上做事：只看不改的不算。 */
function remotely(words: readonly string[], reading: Reading) {
  if (basename(words[0] ?? '') !== 'ssh') return false
  const command = words.slice(sshHost(words) + 1).join(' ')
  return flat(command, reading, 1).some(part => classifyCommand(part.join(' ')) !== 'read' && !/^(?:cd|tail|journalctl|uptime|df|du|free|ps|top|uname|whoami|date|systemctl (?:status|is-active|list-\S+)|docker (?:ps|logs|inspect|images)|pm2 (?:list|ls|logs|status))\b/u.test(part.join(' ')))
}

/** 项目里的脚本可能很长，也要整份看完。 */
const wholeFile = 200_000
/** 脚本里说自己所在文件夹的几种写法。 */
const beside = /\$\(dirname (?:-- )?"?\$(?:0|\{0\}|\{BASH_SOURCE(?:\[0\])?\}|BASH_SOURCE)"?\)|\$\{0%\/\*\}/gu
/**
 * 一段步骤会执行的全部命令：里面叫到的 shell 脚本、包管理器脚本也打开看。read 读的是要执行的那一版里的文件，没有为空。
 * 别的语言写的脚本、make 里面做了什么看不出来，只把原文和叫到的其他脚本一起放进 files。
 */
export async function stepParts(run: string, split: Split, read: (path: string) => Promise<string | undefined>, files = new Map<string, string>(), at = '', depth = 0): Promise<string[][]> {
  const found: string[][] = []
  if (depth > 4) return found
  const open = async (path: string) => { const text = await read(path); if (text !== undefined) files.set(path, text); return text }
  // 包管理器用参数换过文件夹的，两处都找。
  const outer: string[] = [], folders = ['', ...[...run.matchAll(/(?:^|\s)(?:-C|--(?:dir|prefix|cwd))[= ]([\w./-]+)/gu)].map(match => match[1]!)]
  for (const words of flat(run, { split, limit: wholeFile, marks: true })) {
    found.push(words)
    if (words[0] === opened) outer.push(at)
    if (words[0] === closed) at = outer.pop() ?? at
    const [program = '', to = ''] = words, one = shape(words), name = basename(program)
    if (program === 'cd' && /^[^/$~-]/u.test(to)) at = join(at, to)
    if (managers.has(name) && one && !one.script) for (const folder of folders) {
      const dir = join(at, folder), file = join(dir, 'package.json'), text = await read(file), task = one.words[1] ?? ''
      let scripts: Record<string, unknown> = {}
      try { scripts = Object((JSON.parse(text ?? '{}') as { scripts?: unknown }).scripts) as typeof scripts } catch { /* 写坏了的，步骤自己会报错。 */ }
      for (const key of ['pre' + task, task, 'post' + task]) if (Object.hasOwn(scripts, key) && typeof scripts[key] === 'string') {
        files.set(file, [files.get(file), scripts[key]].join('\n'))
        found.push(...inside(await stepParts(scripts[key], split, read, files, dir, depth + 1), { marks: true }))
      }
    } else if (/^g?make$/u.test(name)) for (const folder of folders) for (const file of ['GNUmakefile', 'makefile', 'Makefile']) await open(join(at, folder, file))
    else if (one?.script) {
      const file = one.words[0]!, text = await open(join(at, file))
      const sourced = /^(?:source|\.)$/u.test(name)
      if (text !== undefined && !interpreter(name) && (shells.has(name) || sourced || /\.(?:sh|bash|zsh|command)$/u.test(file) || /^#!.*\b(?:ba|z|da)?sh\b/u.test(text))) {
        const parts = await stepParts(text.replace(beside, () => dirname(file)), split, read, files, at, depth + 1)
        found.push(...sourced ? parts : inside(parts, { marks: true }))
      }
    }
  }
  return found
}

/** 开头写在变量、$( ) 里的位置，分成那一截和后面的；$HOME 看得出在哪，不算。 */
function variable(path: string): [head: string, rest: string] | undefined {
  if (path[0] !== '$' || /^\$HOME(?:\/|$)/u.test(path)) return
  const pair = path[1] === '(' ? '()' : path[1] === '{' ? '{}' : undefined
  let end = /^\$\w*/u.exec(path)![0].length
  if (pair) for (let i = 1, depth = 0; i < path.length; i++) {
    if (path[i] === pair[0]) depth++
    if (path[i] === pair[1] && !--depth) { end = i + 1; break }
  }
  return [path.slice(0, end), path.slice(end).replace(/^\/+/u, '')]
}
/** cd 以后到了哪：副本里的从最外层写起，最外层是空的；副本外面的照原文。start 是步骤开始时在的文件夹。 */
function enter(at: string, to: string | undefined, start: string) {
  if (to === undefined) return '~'
  if (to === '-') return start
  const path = to.replace(/\$\{(\w+)\}/gu, '$$$1').replace(/^\$(?:\(pwd\)|PWD)(?=\/|$)/u, '.'), plain = (next: string) => next === '.' ? '' : next.replace(/(?<=.)\/$/u, '')
  const [head, rest] = variable(path) ?? (/^[/~$]/u.test(path) ? undefined : variable(at)) ?? []
  if (head === undefined) return plain(/^[/~$]/u.test(path) ? normalize(path) : join(at, path))
  const next = plain(path.startsWith(head) ? join(rest!, '.') : join(rest!, path))
  // 从认不出的位置只往上走的，多半是脚本自己所在的文件夹往上，到了副本最外层。
  return /^\.\.(?:\/\.\.)*$/u.test(next) ? '' : next ? `${head}/${next}` : head
}

/** 上线用的副本里有什么：停在哪个分支、群的文件夹在里面哪一层、远端叫什么、远端有哪些分支、打过的标签、子模块在哪。 */
export interface Held { branch?: string | undefined; prefix?: string; remotes: readonly string[]; theirs: readonly string[]; tags: readonly string[]; inner: readonly string[] }
/** 一个分支现在是什么内容：点头那一版；它后面又提交过；它往前的一版；远端现在的；接在远端后面又提交过；认不准。 */
type Tip = 'own' | 'added' | 'older' | 'theirs' | 'onto' | 'unsure'
type Wrong = 'pulled' | 'older'
interface Folder { on: string; last?: string; /** 里面的文件还不是点头那一版的。 */ stale: Wrong | undefined; /** 换过来以后动过里面的文件。 */ touched?: boolean }
const wrong = (tip: Tip | undefined): Wrong | undefined => tip === 'theirs' ? 'pulled' : tip === 'older' ? 'older' : undefined
const mine = (tip: Tip | undefined) => tip === 'own' || tip === 'added'
/** 去掉参数和参数自己的值。 */
export const operands = (args: readonly string[], value: RegExp) => args.filter((arg, n) => !arg.startsWith('-') && !value.test(args[n - 1] ?? ''))

/**
 * 步骤里动版本记录的地方有没有不行的。副本里只有当前分支停在点头那一版；别的分支只有远端的记录，换过去拿到的是远端现在的内容。
 * mirror 是会删掉远端别的分支；pulled 是拿远端现在的内容去推、去传，或者和它合并，退回时什么都没变、又会报成功；older 是又往前换了一版；
 * forward 是推代码没写强制，推不回旧的一版。换到别的分支，把做好的内容放进去提交再推的，每次都接在远端后面，不算。
 * to 里放进推给谁：远端的名字，没写是空的；直接写地址、或步骤里另外设的，是那个地址；写在变量里认不准的是 *。推子模块这种别的仓库自己的远端，看不出地址，不放。
 */
export function pushes(parts: readonly string[][], held: Held, to = new Set<string>()): 'mirror' | Wrong | 'forward' | undefined {
  const start = held.prefix ?? '', main = held.branch ?? '', refs = new Map<string, Tip>([[main, 'own']]), tags = new Set(held.tags), remotes = ['origin', ...held.remotes]
  // 步骤另外建出来的文件夹。值为空的是别的仓库，不查。
  const folders = new Map<string, Folder | undefined>([['', { on: main, stale: undefined }]])
  /** 步骤里另外设的远端地址，按「哪个仓库、什么名字」存。 */
  const urls = new Map<string, string>()
  /** 另设了推送地址的，再改平常的地址不管用。 */
  const fixed = new Set<string>()
  let rewritten = false
  /** 步骤里改设置换掉的地址，写在哪里都一样。改写规则、平常推给谁改了的，推到哪就认不准了。 */
  const configure = (key: string, value: string | undefined, store: string, into: Map<string, string>) => {
    const [, name, which] = /^remote\.(.+)\.(push)?url$/iu.exec(key) ?? []
    if (name && value !== undefined && (which || !fixed.has(store + name))) { into.set(store + name, value); if (which && into === urls) fixed.add(store + name) }
    if (/^url\..+\.(?:push)?insteadof$|^remote\.pushdefault$|^branch\..+\.(?:push)?remote$/iu.test(key)) return true
    return false
  }
  let at = start, sure = true, fetched = false, vague = false, bad: Wrong | undefined, lent: Wrong | undefined, sent = false, forward = false
  const made = (path: string) => {
    for (let dir = path; dir && !/^(?:\.|\/|\.\.)$/u.test(dir); dir = dirname(dir)) if (folders.has(dir)) return dir
  }
  const root = (path: string) => {
    const own = path === '' ? '' : made(path)
    if (own !== undefined) return own
    // 位置写在变量里的，不是步骤自己建的、下载的，就当成副本最外层：脚本先 cd 到自己所在的文件夹很常见，跳过去就什么都没查。
    const [head, rest = ''] = variable(path) ?? []
    if (head !== undefined) return made(rest) ?? made(join(start, rest)) ?? ((vague && rest) || rest.startsWith('../') ? undefined : '')
    return /^(?:\.\.(?:\/|$)|[/~$])/u.test(path) || (vague && path !== start) ? undefined : ''
  }
  const move = (from: string, to: string | undefined) => to?.includes('--show-toplevel') ? join(root(from) ?? from, to.slice(to.lastIndexOf(')') + 1)).replace(/^\.$/u, '') : enter(from, to, start)
  /** 这个名字指到哪一版，没有这个名字的为空。 */
  const tip = (word: string, here: Folder): Tip | undefined => {
    const name = /^\$\(git rev-parse (?:-\S+ )*([^\s()]+)\)$/u.exec(word)?.[1] ?? word
    if (name === 'FETCH_HEAD' || /@\{(?:u|upstream|push)\}$/u.test(name)) return 'theirs'
    const base = name.replace(/(?:[~^]\d*|\^\{\w*\}|@\{\d[^}]*\})+$/u, ''), back = /[~^](?:[1-9]|$|[~^])|@\{[1-9]/u.test(name.slice(base.length))
    const found = /^(?:HEAD|@|)$/u.test(base) ? refs.get(here.on) : /^\$(?:RELEASE_COMMIT|\{RELEASE_COMMIT\})$/u.test(base) ? 'own'
      : refs.get(base.replace(/^refs\/heads\//u, '')) ?? (remotes.some(one => base.replace(/^refs\/remotes\//u, '').startsWith(one + '/')) ? 'theirs' : undefined)
    return !back ? found : found === 'own' ? 'older' : found === 'added' ? 'own' : found === 'onto' ? 'unsure' : found
  }
  /** 换分支时，本地没有的名字，git 会照远端那份建一个。 */
  const branch = (word: string, here: Folder): Tip | undefined => tip(word, here) ?? (tags.has(word) ? 'unsure' : held.theirs.includes(word) || (fetched && /^[\p{L}\p{N}_/-]+$/u.test(word)) ? 'theirs' : undefined)
  /** 停到一个分支上。make 是新建的名字，from 是照哪一版，没写就是现在这一版。key 是这个文件夹。 */
  const settle = (here: Folder, key: string, make: string | undefined, from: string | undefined, detach: boolean) => {
    const next = from === undefined ? refs.get(here.on)! : branch(from, here)
    // 不是分支，是把某个文件换回原样。
    if (next === undefined && make === undefined && from!.includes('.')) return
    const plain = from?.replace(/^refs\/heads\//u, '') ?? '', bare = !detach && (refs.has(plain) || held.theirs.includes(plain)) ? plain : undefined, on = make ?? bare ?? '\0' + key
    refs.set(on, next ?? 'unsure')
    if (on !== here.on) here.last = here.on
    here.on = on
    if (from !== undefined) Object.assign(here, { stale: wrong(next), touched: false })
  }

  const outer: string[] = []
  for (const words of parts) {
    if (words[0] === opened) outer.push(at)
    if (words[0] === closed) at = outer.pop() ?? at
    if (words[0] === opened || words[0] === closed) continue
    const program = basename(words[0] ?? ''), args = words.slice(1)
    if (program === 'cd' || program === 'pushd') at = move(at, args.find(arg => arg === '-' || !arg.startsWith('-')))
    if (program === 'popd') at = start
    if (program !== 'git') {
      const here = folders.get(root(at) ?? '\0')
      if (here?.stale) {
        if (program === 'ssh' || published(words)) bad ??= here.stale
        if (!/^(?:cd|pushd|popd|echo|printf|set|export|ls|pwd)$/u.test(program)) here.touched = true
      }
      continue
    }
    let i = 0, dir = at, known = true
    const once: string[] = []
    for (; args[i]?.startsWith('-'); i += /^(?:-[Cc]|--git-dir|--work-tree)$/u.test(args[i]!) ? 2 : 1) {
      if (args[i] === '-C') dir = move(dir, args[i + 1])
      else if (args[i] === '-c') once.push(args[i + 1] ?? '')
      else if (/^--(?:git-dir|work-tree)/u.test(args[i]!)) known = false
    }
    const action = args[i] ?? '', rest = args.slice(i + 1), has = (option: RegExp) => rest.some(arg => option.test(arg))
    const key = root(dir), here = key === undefined ? undefined : folders.get(key), store = (known && here ? '' : key ?? dir) + '\0'
    const pushing = action === 'push' ? rest : /^(?:subtree|lfs)$/u.test(action) && rest[0] === 'push' ? rest.slice(1) : undefined
    if (pushing && !pushing.some(arg => arg === '-n' || dryRun.test(arg))) {
      const name = operands(pushing, /^(?:-[oP]|--(?:push-option|receive-pack|exec|prefix))$/u)[0] ?? '', own = new Map(urls)
      const moved = once.map(one => { const cut = one.indexOf('='); return configure(one.slice(0, cut), one.slice(cut + 1), store, own) }).includes(true), url = own.get(store + (name || 'origin')) ?? name
      // 认不出的写 *，不把变量原样写给他看。网址里账号密码那一截不算，给他看时会去掉。
      if (/[$`]/u.test(url.replace(/^([\w+.-]+:\/\/)?[^/@]*@/u, '$1')) || ((rewritten || moved) && (known && here))) to.add('*')
      else if (url !== name || store === '\0') to.add(url)
      else if (/[:/]/u.test(name)) to.add(name)
      else if (key === undefined && variable(dir)) to.add('*')
    }
    if (action === 'push' && has(/^--(?:mirror|prune)$/u)) return 'mirror'
    if (action === 'remote' && /^(?:add|set-url)$/u.test(rest[0] ?? '')) {
      const [, name, url] = operands(rest, /^-[tm]$/u)
      if (name && url) configure(`remote.${name}.${has(/^--push$/u) ? 'push' : ''}url`, url, store, urls)
    }
    if (action === 'config' && !has(/^(?:--(?:get|unset|list|remove-section|rename-section|edit).*|-[le])$/u)) {
      const words = operands(rest, /^(?:-[ft]|--(?:file|type|default|comment|value))$/u), [key = '', value] = words[0] === 'set' ? words.slice(1) : words
      if (value !== undefined && configure(key, value, store, urls)) rewritten = true
    }
    if (action === 'init' || action === 'clone') {
      const plain = operands(rest, /^(?:-[bojcu]|--(?:branch|depth|origin|config|reference|jobs|filter|template|initial-branch|object-format))$/u)
      const into = action === 'init' ? plain[0] ?? '.' : plain[1] ?? basename(plain[0] ?? '').replace(/\.git$/u, ''), path = enter(dir, into, start)
      sure = false
      // 地址写在变量里，看不出下载到了哪个文件夹。
      if (action === 'clone' && plain.length < 2 && into.includes('$')) vague = true
      else if (!folders.has(path)) folders.set(path, undefined)
      if (action === 'clone' && plain[0]) urls.set(path + '\0origin', plain[0])
      continue
    }
    if (!known || !here) continue
    const now = refs.get(here.on)!, cut = rest.indexOf('--'), before = cut < 0 ? rest : rest.slice(0, cut), plain = positional(before)
    if (action === 'fetch' || action === 'pull') {
      fetched = true
      for (const ref of plain.slice(1)) if (action === 'fetch' && /:(?!refs\/remotes\/)./u.test(ref)) refs.set(ref.slice(ref.indexOf(':') + 1).replace(/^refs\/heads\//u, ''), plain[0] === '.' ? tip(ref.slice(0, ref.indexOf(':')).replace(/^\+/u, ''), here) ?? 'unsure' : 'theirs')
      if (action === 'pull' && mine(now)) bad ??= 'pulled'
    } else if (action === 'remote') {
      if (plain[0] === 'add' && plain[1]) remotes.push(operands(rest, /^-[tm]$/u)[1]!)
      if (plain[0] === 'update') fetched = true
    } else if (action === 'tag') tags.add(operands(rest, /^(?:-[a-z]*[mFu]|--(?:message|file|local-user))$/u)[0] ?? '')
    else if (action === 'submodule') {
      const to = plain[2] ?? basename(plain[1] ?? '').replace(/\.git$/u, '')
      if (plain[0] === 'update') for (const path of held.inner) folders.set(path, undefined)
      else if (plain[0] === 'add') folders.set(enter(dir, to, start), undefined)
    } else if (action === 'branch') {
      if (!plain.length || rest.some(arg => arg.startsWith('-') && !/^(?:-[fmMcCqt]|--(?:force|move|copy|track|no-track|quiet))$/u.test(arg))) continue
      const renames = has(/^(?:-[mM]|--move)$/u), moved = renames || has(/^(?:-[cC]|--copy)$/u), from = moved ? plain.length > 1 ? plain[0]! : here.on : undefined, to = moved ? plain.at(-1)! : plain[0]!
      refs.set(to, (from !== undefined ? refs.get(from) : plain[1] === undefined ? now : tip(plain[1], here)) ?? 'unsure')
      if (renames && from === here.on) here.on = to
    } else if (action === 'worktree') {
      if (plain[0] !== 'add') continue
      const flag = rest.findIndex(arg => /^-[bB]$/u.test(arg)), [, path = '', from] = operands(before, /^-[bB]$/u), to = enter(dir, path, start), made: Folder = { on: here.on, stale: here.stale }
      settle(made, to, flag >= 0 ? rest[flag + 1] : from === undefined ? basename(path) : undefined, from, has(/^(?:-d|--detach)$/u))
      folders.set(to, made)
    } else if (action === 'checkout' || action === 'switch' || action === 'restore') {
      const creates = /^(?:-[bBcC]|--(?:orphan|create|force-create))$/u, flag = action === 'restore' ? -1 : before.findIndex(arg => creates.test(arg)), names = flag < 0 ? plain : operands(before, creates)
      const source = action !== 'restore' ? undefined : before.map((arg, n) => arg === '-s' || arg === '--source' ? before[n + 1] : /^--source=(.+)$/u.exec(arg)?.[1]).find(Boolean)
      if (action === 'restore' || (flag < 0 && (cut >= 0 || names.length > 1))) {
        // 只换里面的文件，不换分支。整个换成远端现在的才算，取一两个文件的不算。
        const from = action === 'restore' ? source : names[0], paths = [...names.filter(name => name !== from), ...(cut < 0 ? [] : rest.slice(cut + 1))], taken = from === undefined ? undefined : branch(from, here)
        if (mine(taken)) here.touched = true
        else if (wrong(taken) && mine(now) && paths.some(path => /^(?:\.|:\/|\*)$/u.test(path))) bad ??= wrong(taken)
      } else if (before.includes('-')) settle(here, key!, undefined, here.last ?? here.on, false)
      else settle(here, key!, flag < 0 ? undefined : before[flag + 1], names[0], has(/^(?:-d|--detach)$/u))
      const tracked = /^(?:-t|--track)$/u, own = names[0]?.split('/').slice(1).join('/')
      // -t origin/名字：照远端那份建一个同名的。
      if (flag < 0 && own && has(tracked)) { refs.set(own, 'theirs'); here.on = own }
    } else if (action === 'reset') {
      if (cut >= 0 || plain.length > 1 || (plain[0]?.includes('.') && tip(plain[0], here) === undefined && !tags.has(plain[0]))) continue
      const next = plain[0] === undefined ? now : tip(plain[0], here) ?? 'unsure'
      refs.set(here.on, next)
      // 只挪记录、不动内容的，接着提交的还是这一版的内容。
      if (has(/^--(?:hard|merge|keep)$/u)) Object.assign(here, { stale: wrong(next), touched: false })
    } else if (/^(?:merge|rebase|cherry-pick|revert)$/u.test(action)) {
      if (has(/^--(?:abort|continue|skip|quit)$/u)) continue
      const from = operands(before, /^(?:-[mFXs]|--(?:message|file|strategy|strategy-option|onto))$/u).map(word => tip(word, here))
      if (action === 'revert') bad ??= mine(now) ? 'older' : wrong(now) ?? (now === 'onto' ? 'pulled' : undefined)
      else if (!mine(now)) { if (from.some(mine) || (action === 'cherry-pick' && now !== 'unsure')) bad ??= wrong(now) ?? 'pulled' }
      else if (from.includes('theirs')) bad ??= 'pulled'
      else if (from.includes(undefined)) refs.set(here.on, 'unsure')
    } else if (/^(?:add|rm|mv|stage|apply|read-tree)$/u.test(action)) here.touched = true
    else if (action === 'commit') {
      // 没放进自己的内容，只多一笔空的，线上还是原来那版。
      if (here.stale && !here.touched && has(/^--(?:allow-empty|amend)$/u) && !has(/^(?:-[a-zA-Z]*a[a-zA-Z]*|--all)$/u)) continue
      refs.set(here.on, now === 'theirs' ? 'onto' : now === 'own' ? 'added' : now === 'older' ? here.stale ? 'unsure' : 'added' : now)
      here.stale = undefined
    } else if (action === 'archive') bad ??= has(/^--remote/u) ? undefined : wrong(tip(plain[0] ?? '', here))
    else if (action === 'subtree' && rest[0] === 'push') { if (wrong(now)) bad ??= wrong(now); else forward ||= sure }
    else if (action === 'push') {
      if (rest.some(arg => /^(?:-d|--delete|-n)$/u.test(arg) || dryRun.test(arg))) continue
      const named = operands(rest, /^(?:-o|--push-option|--receive-pack|--exec)$/u).slice(1), all = has(/^--(?:all|branches)$/u)
      if (!named.length && !all && rest.includes('--tags')) continue
      // 参数是外面传进来的，看不出写没写强制。
      const forced = has(/^(?:-[a-z]*f[a-z]*|--force(?:-with-lease)?(?:=.*)?)$/u) || has(/^\$\{?(?:[\d@*]|\w*(?:force|flag|opt|arg))/iu)
      const list = named.length ? named : all ? ['HEAD', held.branch ?? 'HEAD'] : ['HEAD']
      for (const [n, ref] of list.entries()) {
        const colon = ref.lastIndexOf(':'), from = (colon < 0 ? ref : ref.slice(0, colon)).replace(/^\+/u, ''), to = colon < 0 ? from : ref.slice(colon + 1)
        if (ref === 'tag' || list[n - 1] === 'tag' || (!from && ref !== ':') || to.startsWith('refs/tags/') || (tags.has(from) && to === from)) continue
        const what = tip(from, here), off = wrong(what)
        // 推之前先把线上现在那份另存一个名字，也是这个写法，所以要等看完有没有推点头那一版再说。
        if (off && !/^(?:HEAD|@|)$/u.test(from) && (to !== from || !held.theirs.includes(to))) lent ??= off
        else if (off) bad ??= off
        else {
          sent ||= mine(what)
          forward ||= sure && !forced && !ref.startsWith('+') && what !== 'onto' && what !== 'unsure'
        }
      }
    }
  }
  return bad ?? folders.get('')!.stale ?? (sent ? undefined : lent) ?? (forward ? 'forward' : undefined)
}

/** 步骤由 zsh 执行：$RELEASE_COMMIT 不写花括号、紧跟着冒号和这些字母，会被当成改写值的写法，推的就不是那个版本号了。单引号里的、转义过的不归它展开。 */
export function cutShort(run: string) {
  return /\$RELEASE_COMMIT:[gwf]*[acehlqrstuAPQ&]/u.test(run.replace(/\\[\s\S]|"(?:[^"\\]|\\[\s\S])*"|'[^']*'/gu, part => part[0] === '\\' || part[0] === "'" ? ' ' : part.replace(/\\[\s\S]/gu, ' ')))
}

/** 文字里有没有写着这几个文件夹的完整位置，写成 ~/、$HOME/ 的也算。只按文字找，引号和转义去掉再比。 */
export function mentions(text: string, dirs: readonly string[], home: string) {
  const shown = text.normalize('NFC').replace(/["']|\\(?=[^\w])/gu, '')
  return dirs.map(dir => dir.normalize('NFC')).some(dir => [dir, ...(dir.startsWith(home + '/') ? ['~', '$HOME', '${HOME}'].map(start => start + dir.slice(home.length)) : [])].some(path => {
    for (let at = shown.indexOf(path); at >= 0; at = shown.indexOf(path, at + 1)) if (!/^[\p{L}\p{N}_.-]/u.test(shown.slice(at + path.length, at + path.length + 2))) return true
    return false
  }))
}

/** 文字里写的位置，本机真有的，是不是落在项目文件夹里：从别处的链接进来，用的一样是项目里此刻的内容。real 给出真实位置，没有这个位置的为空。 */
export async function leads(text: string, root: string, home: string, real: (path: string) => Promise<string | undefined>) {
  const shown = text.normalize('NFC').replace(/["']|\\(?=[^\w])/gu, '').replace(/(?<![\w./:-])(?:~|\$HOME|\$\{HOME\})(?=\/)/gu, () => home), known = new Map<string, Promise<string | undefined>>()
  const ask = (path: string) => { if (!known.has(path)) known.set(path, real(path)); return known.get(path)! }
  for (const [, line] of shown.matchAll(/(?<![^\s=(,;&|<>[{`])(?=(\/[^/\s][^\n]{0,1000}))/gu)) {
    let path = '', found: string | undefined
    for (const part of line!.slice(1).split('/')) {
      // 名字里可能有空格，也可能到空格就写完了：从长到短试，哪个真有算哪个。
      const ends = [part.length, ...[...part.matchAll(/[\s;&|<>(),`]/gu)].map(match => match.index).reverse()]
      let end: number | undefined
      for (const at of ends) if (at && (found = await ask(`${path}/${part.slice(0, at)}`)) !== undefined) { end = at; break }
      if (end === undefined) break
      path += '/' + part.slice(0, end)
      if (end < part.length) break
    }
    const last = (path && await ask(path))?.normalize('NFC')
    if (last === root.normalize('NFC') || last?.startsWith(root.normalize('NFC') + '/')) return true
  }
  return false
}

export function releaseGuard(command: string, registered: readonly string[], split: Split): 'registered' | 'publish' | undefined {
  const reading: Reading = { split, limit: tooLong }, parts = flat(command, reading), moved = parts.some(([program]) => program === 'cd' || program === 'pushd')
  let near = false
  for (const step of registered) {
    const wanted = flat(step, { split, limit: tooLong }), shapes = wanted.map(shape)
    if (!wanted.length) continue
    if (parts.some((_, at) => shapes.every((one, i) => parts[at + i] !== undefined && compare(parts[at + i]!, one, moved) === 'same'))) return 'registered'
    for (const [i, one] of wanted.entries()) if (!ordinary(one)) for (const part of parts) {
      const found = compare(part, shapes[i], moved)
      if (found === 'same') return 'registered'
      near ||= found === 'near'
    }
  }
  if (near || reading.long || parts.some(part => published(part) || remotely(part, reading))) return 'publish'
}
