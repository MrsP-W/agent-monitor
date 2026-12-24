import { basename } from 'node:path'
import { autoAnswer, commandOf } from './look-only.ts'

/** 不经派活命令也会开始新活的工具。工作流一次能起几十个子助手；派活桥接工具是在另一头起。 */
const tools = new Map<string, 'delegate' | 'helper'>([
  ['Agent', 'helper'], ['Task', 'helper'], ['Workflow', 'helper'], ['mcp__agent-bridge__dispatch', 'delegate'], ['mcp__agent-bridge__ask', 'delegate'],
])

/** 总负责动手前来问时，认出这一步是不是又开始一份新的活。只读的派活、代码审查、资料查询也算。 */
export function newWork(tool: string, input: Record<string, unknown>): 'delegate' | 'helper' | undefined {
  const command = commandOf(input)
  return tools.get(tool) ?? (command !== undefined && delegates(command) ? 'delegate' : undefined)
}

/** 派活命令的名字只有一份清单，在自动开工拦派活那里。 */
const listed = (name: string) => { const answer = autoAnswer('Bash', { command: name }); return typeof answer === 'object' && 'deny' in answer }
/** 不经派活命令、直接起一个助手，也是新的活；看版本、登录这些不是。 */
const direct = new Map<string, RegExp>([['codex', /^(?:exec|e|review)$/u], ['claude', /^(?:-\w*p|--print)$/u], ['agy', /^(?:-\w*p|--print)$/u]])
/** 写在真要跑的命令前面的字。 */
const lead = new Set(['{', '}', '!', 'if', 'then', 'elif', 'else', 'while', 'until', 'do', 'export', 'local', 'readonly', 'declare'])
/** 替别的命令起头的，后面跟着的才是真要跑的；值是要另带一个参数的选项。 */
const wrappers = new Map<string, RegExp>([
  ['nohup', /^$/u], ['command', /^$/u], ['exec', /^-a$/u], ['time', /^-[fo]$/u], ['nice', /^-n$/u], ['caffeinate', /^-[tw]$/u], ['env', /^(?:-[uCPS]|--unset|--chdir)$/u],
  ['timeout', /^(?:-[ks]|--kill-after|--signal)$/u], ['gtimeout', /^(?:-[ks]|--kill-after|--signal)$/u], ['xargs', /^-\w*[IJLnPRSsEad]$/u],
])
const shells = new Set(['bash', 'zsh', 'sh', 'dash'])

/** 看每一条真要跑的是什么，不看哪里提到了名字：查找、提交说明里写着派活命令的，都是手上的活。 */
function delegates(command: string, values = new Map<string, string>()): boolean {
  return commands(command).some(({ words, input }) => {
    const rest = [...words]
    while (rest.length) {
      const word = rest.shift()!, set = /^(\w+)=(.*)$/su.exec(word)
      if (set) { values.set(set[1]!, set[2]!); continue }
      if (lead.has(word)) continue
      const text = word.replace(/\$(?:(\w+)|\{(\w+)\})/gu, (all, a: string | undefined, b: string | undefined) => values.get((a ?? b)!) ?? all)
      const name = basename(/^\$\((?:which|command -v|type -p|whence -p)\s+(\S+)\s*\)$/u.exec(text)?.[1] ?? text)
      if (listed(name)) return true
      const starts = direct.get(name)
      if (starts) return rest.some(item => starts.test(item))
      if (name === 'eval') return delegates(rest.join(' '), values)
      if (shells.has(name)) {
        const script = rest.findIndex(item => /^-[a-z]*c$/u.test(item)), file = rest.find(item => !item.startsWith('-'))
        return script >= 0 ? delegates(rest[script + 1] ?? '', values) : listed(basename(file ?? '')) || input.some(body => delegates(body, values))
      }
      const valued = wrappers.get(name)
      // 只是问一个命令装在哪。
      if (!valued || name === 'command' && /^-[vV]$/u.test(rest[0] ?? '')) return false
      while (rest[0]?.startsWith('-')) if (valued.test(rest.shift()!)) rest.shift()
      if (name.endsWith('timeout')) rest.shift()
    }
    return false
  })
}

/** 一条要跑的命令：去掉引号的每个词，和从 << 喂给它的正文。 */
interface Command { words: string[]; input: string[] }

/** 把一段命令拆成一条一条，套在 $( )、反引号、括号里的也拆出来。引号里、正文里的分隔符不算。 */
function commands(text: string): Command[] {
  const found: Command[] = []
  let at = 0
  const inner = (close: ')' | '`') => { const start = at; read(close); return `$(${text.slice(start, at - 1)})` }
  /** 双引号里也会跑的那两种写法。 */
  const nested = (char: string) => {
    if (char === '`') return inner('`')
    if (char !== '$' || text[at] !== '(') return
    at++
    return inner(')')
  }
  const read = (close?: ')' | '`') => {
    let now: Command = { words: [], input: [] }, word: string | undefined, target: 'file' | 'text' | undefined
    let bodies: { end: string; to: Command }[] = []
    const endWord = () => {
      if (word === undefined) return
      if (target === 'text') now.input.push(word)
      else if (!target) now.words.push(word)
      word = target = undefined
    }
    const end = () => {
      endWord()
      target = undefined
      if (now.words.length) found.push(now)
      now = { words: [], input: [] }
    }
    while (at < text.length) {
      const char = text[at++]!
      if (char === close) break
      const ran = nested(char)
      if (ran !== undefined) word = (word ?? '') + ran
      else if (char === '\\') { const next = text[at++]; if (next !== '\n') word = (word ?? '') + (next ?? '') }
      else if (char === "'") {
        const until = text.indexOf("'", at), stop = until < 0 ? text.length : until
        word = (word ?? '') + text.slice(at, stop)
        at = stop + 1
      } else if (char === '"') {
        word ??= ''
        for (let next = text[at++]; next !== undefined && next !== '"'; next = text[at++]) word += next === '\\' ? text[at++] ?? '' : nested(next) ?? next
      } else if (char === '#' && word === undefined) { const line = text.indexOf('\n', at); at = line < 0 ? text.length : line }
      else if (char === '<' || char === '>') {
        if (/^\d+$/u.test(word ?? '')) word = undefined
        endWord()
        const here = /<-?[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;&|()<>'"]+))/uy
        here.lastIndex = at
        const body = char === '<' && !text.startsWith('<<', at) && here.exec(text)
        if (body) { bodies.push({ end: body[1] ?? body[2] ?? body[3]!, to: now }); at = here.lastIndex; continue }
        target = char === '<' && text.startsWith('<<', at) ? 'text' : 'file'
        while (/[<>&|]/u.test(text[at] ?? '')) at++
      } else if (char === '(') { end(); read(')') }
      else if (char === '\n') {
        end()
        for (const { end: last, to } of bodies) {
          const lines: string[] = []
          while (at < text.length) {
            const stop = text.indexOf('\n', at), line = text.slice(at, stop < 0 ? undefined : stop)
            at = stop < 0 ? text.length : stop + 1
            if (line.trim() === last) break
            lines.push(line)
          }
          to.input.push(lines.join('\n'))
        }
        bodies = []
      } else if (/[;&|)]/u.test(char)) end()
      else if (/\s/u.test(char)) endWord()
      else word = (word ?? '') + char
    }
    end()
  }
  read()
  return found
}
