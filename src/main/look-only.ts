import { join } from 'node:path'

/**
 * 总指挥选「只看不改」时，Claude 和它的子 Agent 每次动手前监控台怎么答。
 * 命令不逐条猜会不会写：末尾加一行记号，由 shell 外壳把它放进系统沙箱里跑，读得到、写不了、连不上网。
 * 记号加在末尾、原命令不动，使用者自己设的禁用规则照样认得出来。
 */
const MARK = '# agent-monitor-look'
/** 只会读、只会说、只管自己任务的工具。没列出来的（改文件、连接器、定时任务……）一律不放行。 */
const READING = new Set(['Read', 'Grep', 'Glob', 'LS', 'NotebookRead', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'TaskOutput', 'TaskStop', 'BashOutput', 'KillShell',
  'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'Skill', 'ToolSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool'])
const DENIED = '总指挥这句话选的是「只看不改」，这一步会改东西，已经拦下。只查清楚、说结论；要动手，请他在输入框旁切到「动手做」再说一句。'
const DISPATCH = '总指挥这句话选的是「只看不改」，只能派只读的活：codex-worker --read <目录> "任务" 或 agy-ask --read <目录> "任务"。命令单独写，前面最多加「cd 目录 &&」，不接管道和重定向，任务里不放要执行的命令。'

/** 这一步要跑的命令。不只 Bash 会跑，盯着看的 Monitor 也会：参数里带命令的都算，不按工具名认。 */
export const commandOf = (input: { command?: unknown } | undefined) => typeof input?.command === 'string' ? input.command : undefined

/** 一个参数：普通字、单引号、不会执行别的命令的双引号；双引号里只认读文件和整段原文这两种写法。 */
const WORD = /(?:[\w@%+=:,./~-]|'[^']*'|"(?:[^"\\$`]|\\[\s\S]|\$HOME\b|\$\(cat <<'(\w+)'\n(?:(?!\1\n)[^\n]*\n)*\1\n\s*\)|\$\(cat [\w@%+=:,./~-]+\))*")+/y
function words(command: string): string[] | undefined {
  const found: string[] = []
  let at = 0
  while (at < command.length) {
    const gap = /(?:[ \t]|\\\n)*/y
    gap.lastIndex = at
    at += gap.exec(command)![0].length
    if (at === command.length) break
    const joiner = /&&|2>&1(?=\s*$)/y
    joiner.lastIndex = WORD.lastIndex = at
    const word = (joiner.exec(command) ?? WORD.exec(command))?.[0]
    if (!word) return
    found.push(word)
    at += word.length
  }
  return found
}
const SCRIPTS = /(?:^|[;&|(\n]|\b(?:do|then)\s|=\S*\s)\s*(?:[\w.~$/-]*\/)?(?:codex-worker|codex-review|agy-worker|agy-ask)(?:\s|$)/u

/** 是只读派活就返回换成 ~/bin 完整路径的命令。派活脚本自带沙箱，系统沙箱不能套两层，所以认准写法和装在哪才放行。 */
function readOnlyDispatch(command: string, home: string) {
  const list = words(command.trim())
  if (!list) return
  const tail = list.at(-1) === '2>&1' ? [list.pop()!] : []
  const lead = list[0] === 'cd' && list[2] === '&&' ? list.splice(0, 3) : []
  if (list.includes('&&') || list.includes('2>&1')) return
  const name = ['~/bin/', join(home, 'bin') + '/'].reduce((text, dir) => text.startsWith(dir) ? text.slice(dir.length) : text, list[0] ?? '')
  if (name !== 'agy-ask' && !(name === 'codex-worker' && list[1] === '--read')) return
  if (name === 'agy-ask' && list.includes('--research')) return  // 联网调研已停用，只交 Gemini
  return [...lead, `'${join(home, 'bin', name).replaceAll("'", `'"'"'`)}'`, ...list.slice(1), ...tail].join(' ')
}

// 沙箱和写文件工具共用副本根目录之后的路径规则。沙箱正则用字符组同时匹配大小写。
const protectedPath = '/([^/]+/)*[.](git|claude|mcp[.]json)(/|$)'.replace(/[a-z]/gu, c => `[${c}${c.toUpperCase()}]`)
export const protectedCopyPath = new RegExp('^' + protectedPath, 'u')

type AutoAnswer = LookAnswer | 'ask' | 'allow' | { allow: true; input: Record<string, unknown> }
export function autoAnswer(tool: string, input: Record<string, unknown>, look = false): AutoAnswer {
  if (tool === 'Bash') {
    if (typeof input.command !== 'string' || SCRIPTS.test(input.command)) return { deny: '自动开工时不能派活，请自己做。' }
    const marked = { ...input, command: input.command + '\n' + MARK + (look ? '-readonly' : '') }
    return look ? { input: marked } : { allow: true, input: marked }
  }
  const isolated = ['Agent', 'Task'].includes(tool) && input.isolation !== undefined
  if (!isolated && READING.has(tool) && !['WebFetch', 'WebSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool', 'Skill'].includes(tool)) return look ? undefined : 'allow'
  if (look) return { deny: DENIED }
  // 写文件工具要等主进程核实真实落点后才能放行。
  if (!['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) return 'ask'
}

export type LookAnswer = { deny: string } | { input: Record<string, unknown> } | undefined
/** undefined 是原样放行，input 是换成这份参数再跑。 */
export function lookAnswer(tool: string, input: Record<string, unknown>, home: string): LookAnswer {
  if (tool === 'Bash') {
    const command = input.command
    if (typeof command !== 'string') return { deny: DENIED }
    const dispatch = readOnlyDispatch(command, home)
    if (dispatch) return { input: { ...input, command: dispatch } }
    if (SCRIPTS.test(command)) return { deny: DISPATCH }
    return { input: { ...input, command: command + '\n' + MARK } }
  }
  // 子 Agent 要另开工作树或送到别处跑的，也是在改东西。
  if (!READING.has(tool) || ((tool === 'Agent' || tool === 'Task') && input.isolation !== undefined)) return { deny: DENIED }
}

/** 替 Claude 起 shell 的外壳：带记号的命令进沙箱，其余照旧。 */
export const lookShell = `#!/bin/sh
case "$*" in *'${MARK}'*) 
  # Claude 在末尾记当前文件夹，只放行这条命令自己的那个文件。
  all="$*"; cwd="\${all##*>| }"
  case "$cwd" in /tmp/*/*|*[!0-9a-z/-]*) cwd=/dev/null;; /tmp/claude-*-cwd) cwd="/private$cwd";; *) cwd=/dev/null;; esac
  case "$all" in *'${MARK}-readonly'*) if [ -n "$AGENT_MONITOR_READ_PROFILE" ]; then AGENT_MONITOR_LOOK_PROFILE="$AGENT_MONITOR_READ_PROFILE"; fi;; esac
  export TMPDIR="$AGENT_MONITOR_LOOK_TMP" TMPPREFIX="$AGENT_MONITOR_LOOK_TMP/zsh"
  exec /usr/bin/sandbox-exec -D "CWD=$cwd" -p "$AGENT_MONITOR_LOOK_PROFILE" "$AGENT_MONITOR_SHELL" "$@";; esac
exec "$AGENT_MONITOR_SHELL" "$@"
`
/** 两种模式都放行设备、命令的当前目录记录和专用临时目录。自动开工另放行副本，排除外部程序会读取执行的配置。temp 和 copy 要用真实路径。 */
export function lookProfile(temp: string, copy?: string) {
  const path = (text: string) => '"' + text.replace(/["\\]/gu, '\\$&') + '"'
  return ['(version 1)', '(allow default)', '(deny file-write*)',
    '(allow file-write* (subpath "/dev") (literal (param "CWD")))',
    `(allow file-write* (subpath ${path(temp)}))`,
    ...(copy ? [`(allow file-write* (subpath ${path(copy)}))`,
      `(deny file-write* (regex (string-append "^" (regex-quote ${path(copy)}) #"${protectedPath}")))`] : []),
    '(deny network*)', '(deny user-preference-write)', '(deny signal)', '(allow signal (target same-sandbox))',
    `(deny process-exec ${['/bin/launchctl', '/usr/bin/open', '/usr/bin/osascript', '/usr/bin/shortcuts', '/usr/bin/security'].map(item => `(literal ${path(item)})`).join(' ')})`].join('')
}
