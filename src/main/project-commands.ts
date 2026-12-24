import { lstat, readFile, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { digestOf } from '../shared/consent.ts'
import { riskKinds, type CommandKind, type CommandsView, type RiskKind } from '../shared/project.ts'
import { record } from './committee-proposal.ts'

/**
 * 总负责写在项目里的几段命令。助手随时能改这份文件，所以这里读到的只拿来给他看、和他同意过的比；
 * 执行的永远是他点过头、另存在 settings.json 里的那一份。
 */
export const commandFile = '项目命令.json'
export const commandKinds = ['check', 'release', 'verify', 'rollback'] as const satisfies readonly CommandKind[]

export interface CommandStep { run: string; say: string }
export interface ProjectCommands {
  version: 1
  /** 断网、不开本机端口也能跑完。 */
  check?: CommandStep
  release?: CommandStep
  /** 线上就是这一版时退出码为 0。 */
  verify?: CommandStep
  rollback?: CommandStep & { cannot: string[] }
  risks?: Partial<Record<RiskKind, string>>
  /** 上线要带、但不在版本记录里的文件，只写相对路径。 */
  carry?: string[]
  /** 怎么认出新版：打开网站看到什么，就是这一版。 */
  tell?: string
}
/** why 直接给他看，说清是哪里不对。 */
export type CommandsRead = { state: 'missing' } | { state: 'ok'; commands: ProjectCommands } | { state: 'broken'; why: string }

/** 他点过头的一段：监控台自己存的原文。 */
export interface AgreedStep extends CommandStep { digest: string; at: number }
export type AgreedSteps = Partial<Record<CommandKind, AgreedStep>>

// 只看这一份文件，不知道项目填没填网址，分不出该叫上线还是交付。
const names: Record<CommandKind, string> = { check: '检查', release: '上线或交付', verify: '核实', rollback: '退回' }
const maxRun = 500, maxTell = 200, maxCarry = 20
// 换行以外，控制字符和改变显示方向的字符也会让他看到的和真正执行的不一样。
const hidden = /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u

class Refused extends Error {}
function check(ok: unknown, why: string): asserts ok { if (!ok) throw new Refused(why) }
function known(value: unknown, keys: readonly string[], where: string): asserts value is Record<string, unknown> {
  check(record(value), where + '的格式不对')
  const extra = Object.keys(value).filter(key => !keys.includes(key))
  check(!extra.length, `${where}多了不认识的内容：${extra.join('、')}`)
}
function text(value: unknown, what: string, max = Infinity): asserts value is string {
  check(typeof value === 'string' && value.trim(), what + '没有写，或者是空的')
  check(value.length <= max, `${what}超过 ${max} 字`)
  check(!hidden.test(value), what + '要写成一行，也不能夹着看不见的字符')
}
function texts(value: unknown, what: string): asserts value is string[] {
  check(Array.isArray(value), what + '要写成一条一条的')
  for (const item of value) text(item, what)
}
const broken = (error: unknown): CommandsRead => {
  if (error instanceof Refused) return { state: 'broken', why: `${commandFile} 现在不能用：${error.message}。` }
  throw error
}

/** 只看内容，不看带的文件在不在：合回和上线读的是某一次提交里的那一份，不一定在项目文件夹里。 */
export function parseCommands(raw: string): CommandsRead {
  try {
    let value: unknown
    try { value = JSON.parse(raw) } catch { throw new Refused('格式不对') }
    check(record(value), '格式不对')
    // 先看版本：新版多出来的内容不该说成「不认识」。
    check(Number.isInteger(value.version) && value.version as number >= 1, '没有写版本 version')
    check(value.version === 1, '它是给更新的版本写的，这一版监控台看不懂')
    known(value, ['version', ...commandKinds, 'risks', 'carry', 'tell'], '里面')
    for (const kind of commandKinds) {
      const step = value[kind], name = `「${names[kind]}」那一段`
      if (step === undefined) continue
      known(step, kind === 'rollback' ? ['run', 'say', 'cannot'] : ['run', 'say'], name)
      text(step.run, name + '的步骤', maxRun)
      text(step.say, name + '的说明', maxRun)
      if (kind === 'rollback') texts(step.cannot, name + '退不回来的事（cannot）')
    }
    if (value.risks !== undefined) {
      known(value.risks, riskKinds, '风险说明')
      for (const risk of Object.values(value.risks)) text(risk, '风险说明')
    }
    if (value.carry !== undefined) {
      texts(value.carry, '另外要带上的文件')
      check(value.carry.length <= maxCarry, `另外要带上的文件超过 ${maxCarry} 个`)
      for (const path of value.carry) check(!isAbsolute(path) && !path.split('/').includes('..'), `另外要带上的「${path}」不能写项目外的位置`)
    }
    if (value.tell !== undefined) text(value.tell, '怎么认出新版', maxTell)
    return { state: 'ok', commands: value as unknown as ProjectCommands }
  } catch (error) { return broken(error) }
}

/**
 * 带的文件不能借链接指到项目外面。一层一层走，中间哪一层是链接都查；文件还没有的不算错，上线时再说。
 * 查完到真正复制之间还可能被换掉，所以上线复制时要再查一次。
 */
export async function checkCarry(dir: string, paths: readonly string[]): Promise<string | undefined> {
  const root = await realpath(dir)
  for (const path of paths) {
    let at = root, there = true
    for (const part of path.split('/')) {
      const info = await lstat(at = join(at, part)).catch(error => { if (error.code === 'ENOENT') return; throw error })
      if (!info) { there = false; break }
      if (!info.isSymbolicLink()) continue
      const target = await realpath(at).catch(() => undefined)
      if (!target?.startsWith(root + '/')) return `另外要带上的「${path}」是个链接，指到了项目外面，或者指的东西不在了`
      at = target
    }
    // 文件夹里面还可能有指到外面的链接，所以只收一个个文件。
    if (there && !(await stat(at)).isFile()) return `另外要带上的「${path}」不是文件，要一个个文件写`
  }
}

/** 项目文件夹里现在的那一份。 */
export async function readCommands(dir: string): Promise<CommandsRead> {
  try {
    let raw: string
    try { raw = await readFile(join(dir, commandFile), 'utf8') } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' }
      throw new Refused('文件读不出来')
    }
    const read = parseCommands(raw)
    if (read.state !== 'ok') return read
    const problem = await checkCarry(dir, read.commands.carry ?? []).catch(() => '另外要带上的文件读不出来')
    check(!problem, problem!)
    return read
  } catch (error) { return broken(error) }
}

/** 一段的摘要：他看到的是哪一段、说明和原文。段名也算进去，同意检查不能当成同意上线。 */
export const stepDigest = (kind: CommandKind, { run, say }: CommandStep) => digestOf({ kind, run, say })

/** 和他同意过的一段一段比，拼成给他看的那一份。没有 was 的是没同意过，有的是和上次不一样。 */
export function commandsView(commands: ProjectCommands, agreed: AgreedSteps = {}): CommandsView {
  const items = commandKinds.flatMap((kind): CommandsView['items'] => {
    const step = commands[kind], before = agreed[kind]
    if (!step) return []
    const { run, say } = step, same = before?.digest === stepDigest(kind, step)
    // 说明变了就连上次的说明一起给：命令没变时，两份原文一样，他看不出差别在哪。
    return [{ kind, say, run, agreed: same, ...(before && !same && { was: before.say === say ? before.run : before.say + '\n' + before.run }) }]
  })
  return { digest: digestOf(items), items }
}

/** 他点了头的那几段，照着存进 settings.json 的 commands；别的段不动。 */
export function agreeSteps(commands: ProjectCommands, kinds: readonly CommandKind[], at: number): AgreedSteps {
  return Object.fromEntries(kinds.flatMap(kind => {
    const step = commands[kind]
    return step ? [[kind, { digest: stepDigest(kind, step), at, run: step.run, say: step.say }]] : []
  }))
}
