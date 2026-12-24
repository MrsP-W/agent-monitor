import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it as test, vi } from 'vitest'
import type { Groups } from '../../src/main/groups.ts'
import * as leftClaude from '../../src/main/left-claude.ts'
import { cleanups, setup, until } from './groups-fixture.ts'

/** 没人管的进程由 1 号接手，只有 Mac 上一定是这样：Linux 上可能归别的进程收养。 */
const it = test.skipIf(process.platform !== 'darwin')
const { stopLeftClaudes } = leftClaude
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
let count = 0
/** 监控台被强行关掉后没人管的 Claude：起它的那个进程已经没了。它自己又起了一个，当作派出去的活。 */
async function left(home: string, args: string[]) {
  const file = join(home, `没人管的${count++}.cjs`), note = file + '.编号'
  await writeFile(file, `const { pid } = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
require('node:fs').writeFileSync(${JSON.stringify(note)}, process.pid + ' ' + pid + '。')
setInterval(() => {}, 1000)`)
  execFileSync(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, JSON.parse(process.argv[1]), { detached: true, stdio: 'ignore' }).unref()`, JSON.stringify([file, ...args])])
  let text = ''
  await until(async () => expect(text = await readFile(note, 'utf8')).toMatch(/。$/u))
  const [claude, task] = text.slice(0, -1).split(' ').map(Number) as [number, number]
  cleanups.push(async () => { for (const pid of [claude, task]) if (alive(pid)) process.kill(pid, 'SIGKILL') })
  return { claude, task }
}

/** 说过一句，监控台和 Claude 一起没了。args 是监控台真起 Claude 时用的那些。 */
async function gone() {
  const at = await setup(), first = at.open()
  expect(await first.say('cg-1', '一直干')).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  const { args } = (await at.calls())[0]!, session = await at.session();
  (first as unknown as { live: Map<string, { child: ChildProcessWithoutNullStreams }> }).live.get('cg-1')!.child.kill('SIGKILL')
  await until(async () => expect((await first.chat('cg-1'))!.messages.at(-1)).toMatchObject({ kind: 'failed' }))
  await first.shutdown()
  expect(args.at(-1)).toBe(session)
  return { at, args, session }
}

it.each([['重新打开', (groups: Groups) => groups.resume()], ['还没接上就先说了一句', (groups: Groups) => groups.say('cg-1', '接着干')]])('监控台被强行关掉时还在干的 Claude，%s时先停掉，派出去的活和不是它的都不碰', async (_, act) => {
  const { at, args, session } = await gone(), other = randomUUID()
  const mine = await left(at.home, args), stranger = await left(at.home, [...args.slice(0, -1), other])
  // 他自己在终端里接着这段对话用的，参数不一样。
  const own = await left(at.home, ['--resume', session])
  await act(at.open())
  await until(() => expect(alive(mine.claude)).toBe(false))
  expect([mine.task, stranger.claude, stranger.task, own.claude, own.task].map(alive)).toEqual([true, true, true, true, true])
})

it('留下的是自动开工，连它起的命令一起停，换过的旧对话也认得', async () => {
  const { at, args, session } = await gone(), path = join(at.store, 'groups.json'), index = JSON.parse(await readFile(path, 'utf8')), auto = randomUUID(), past = randomUUID()
  index['cg-1'].past = [past]
  index['thing:自动'] = { dir: at.dir, session: auto, thing: { parent: 'cg-1', title: '自动', state: 'open', openedAt: 1, root: at.dir, copy: at.dir, base: 'x', auto: true } }
  await writeFile(path, JSON.stringify(index))
  const runs = await Promise.all([auto, past, session].map(id => left(at.home, [...args.slice(0, -1), id])))
  await at.open().resume()
  await until(() => expect(runs.map(({ claude, task }) => [alive(claude), alive(task)])).toEqual([[false, false], [false, true], [false, true]]))
})

it('起它的程序还在的不算留下的：另一个监控台可能正用着同一段对话', async () => {
  const { at, args, session } = await gone(), file = join(at.home, '正用着的.cjs')
  await writeFile(file, 'setInterval(() => {}, 1000)')
  // 上级是别的程序，不是自己，也还活着。
  const parent = spawn(process.execPath, ['-e', `const { pid } = require('node:child_process').spawn(process.execPath, JSON.parse(process.argv[1]), { stdio: 'ignore' }); console.log(pid); setInterval(() => {}, 1000)`, JSON.stringify([file, ...args])], { stdio: ['ignore', 'pipe', 'ignore'] })
  const claude = Number(await new Promise(resolve => parent.stdout.once('data', resolve)))
  cleanups.push(async () => { for (const pid of [claude, parent.pid!]) if (alive(pid)) process.kill(pid, 'SIGKILL') })
  // 不按整组停：这里的 Claude 没有自成一组，按整组停本来就停不到，测不出来。
  await stopLeftClaudes(new Map([[session, false]]))
  await new Promise(resolve => setTimeout(resolve, 200))
  expect([claude, parent.pid!].map(alive)).toEqual([true, true])
})

it('claude 命令外面套了几层，每层参数都一样：里面真在干活的也停掉', async () => {
  const { at, args, session } = await gone(), file = join(at.home, '套着的.cjs'), note = file + '.编号'
  await writeFile(file, `const fs = require('node:fs'), [note, layers, ...args] = process.argv.slice(2)
fs.appendFileSync(note, process.pid + ' ')
if (+layers) require('node:child_process').spawn(process.execPath, [__filename, note, layers - 1, ...args], { stdio: 'ignore' })
setInterval(() => {}, 1000)`)
  execFileSync(process.execPath, ['-e', `require('node:child_process').spawn(process.execPath, JSON.parse(process.argv[1]), { detached: true, stdio: 'ignore' }).unref()`, JSON.stringify([file, note, '2', ...args])])
  let pids: number[] = []
  await until(async () => expect(pids = (await readFile(note, 'utf8')).trim().split(' ').map(Number)).toHaveLength(3))
  cleanups.push(async () => { for (const pid of pids) if (alive(pid)) process.kill(pid, 'SIGKILL') })
  await stopLeftClaudes(new Map([[session, false]]))
  await until(() => expect(pids.map(alive)).toEqual([false, false, false]))
})

it('查进程那一下没查成，不算找过：下次起 Claude 以前再找一遍', async () => {
  const { at, args } = await gone(), mine = await left(at.home, args), groups = at.open()
  const find = vi.spyOn(leftClaude, 'stopLeftClaudes').mockRejectedValueOnce(new Error('ps 超时'))
  await groups.resume()
  expect(alive(mine.claude)).toBe(true)
  await groups.say('cg-1', '接着干')
  await until(() => expect(alive(mine.claude)).toBe(false))
  // 找成了就不再找。
  await groups.stopLeft()
  expect(find).toHaveBeenCalledTimes(2)
  find.mockRestore()
})

it('监控台自己正开着的 Claude 不算留下的', async () => {
  const at = await setup(), groups = at.open()
  expect(await groups.say('cg-1', '一直干')).toBe('ok')
  await until(async () => expect(await at.texts()).toHaveLength(1))
  await stopLeftClaudes(new Map([[await at.session(), true]]))
  await new Promise(resolve => setTimeout(resolve, 200))
  expect(alive((await at.calls())[0]!.pid)).toBe(true)
})
