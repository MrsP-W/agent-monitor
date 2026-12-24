import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { command } from '../command.ts'
import { AcceptanceBook, codeState, cutShort, type CheckHost } from '../../src/main/acceptance.ts'
import { Committee, validCase, type StageProgress } from '../../src/main/committee.ts'
import { firstMessage } from '../../src/main/committee-build.ts'
import { Stages, stageState, type StageFacts, type StageGroups } from '../../src/main/project-stage.ts'
import { ProjectStore } from '../../src/main/project-store.ts'
import { Releases, type ReleaseHost } from '../../src/main/release.ts'
import type { AgentQuota, GroupSay } from '../../src/shared/dispatch.ts'
import { needsLook, type LimitsView, type StageReview, type StageState } from '../../src/shared/project.ts'

/** 记录存盘时按先后做了什么：先把新的一份写进磁盘，再换上，再把文件夹写进磁盘。 */
const disk = vi.hoisted(() => [] as string[])
vi.mock('node:fs/promises', async load => {
  const real = await load<typeof import('node:fs/promises')>(), name = (path: unknown) => String(path).split('/').at(-1)!.replace(/\.[0-9a-f]{12}\.tmp$/u, '')
  return { ...real,
    writeFile: (async (path, data, options) => { if (options && typeof options === 'object' && 'flush' in options && options.flush) disk.push('写进磁盘 ' + name(path)); return real.writeFile(path, data, options) }) as typeof real.writeFile,
    rename: (async (from, to) => { await real.rename(from, to); disk.push('换上 ' + name(to)) }) as typeof real.rename,
    open: (async (path, ...rest) => {
      const file = await real.open(path, ...rest)
      if ((await file.stat()).isDirectory()) { const sync = file.sync.bind(file); file.sync = async () => { await sync(); disk.push('文件夹') } }
      return file
    }) as typeof real.open }
})

/** 假的三家：照「回答」里写的逐条交结论，没写的都算做到了。 */
const checker = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path'), home = process.env.HOME, agent = path.basename(process.argv[1])
const task = agent === 'claude' ? fs.readFileSync(0, 'utf8') : process.argv.at(-1)
fs.appendFileSync(home + '/问过', agent + '\\n')
fs.writeFileSync(home + '/问题', task)
const said = JSON.parse(fs.readFileSync(home + '/回答', 'utf8')), answer = Array.isArray(said) || typeof said === 'string' ? said : said[agent] ?? []
if (answer === '用完') process.exit(75)
if (answer === '挂起') { fs.writeFileSync(home + '/挂着', JSON.stringify({ pid: process.pid })); setInterval(() => {}, 1000); return }
const ids = [...task.matchAll(/"id":"([a-f0-9-]+)"/g)].map(match => match[1])
const items = ids.map((id, i) => ({ id, state: 'met', text: '看得到。', proof: { path: '页面', start: 1, end: 1 }, ...answer[i] }))
const reply = answer === '看不懂' ? '错' : JSON.stringify({ items })
if (agent === 'claude') console.log(JSON.stringify({ result: reply }))
else {
  const dir = fs.mkdtempSync(home + '/记录 ')
  fs.writeFileSync(dir + (agent === 'codex-worker' ? '/report.md' : '/answer.md'), reply)
  console.log('记录目录：' + dir)
}
`
const clean: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of clean.splice(0).reverse()) await close() })

const titles = ['样子', '找书', '能下单'], day = 86_400_000
interface Setup { stages?: number; /** undefined 是升级前就开工的，没有记进度。 */ progress?: Partial<StageProgress> | undefined; /** 项目放在一个链接指过去的位置。 */ linked?: true; /** 立项时有没有留审查岗。 */ reviewer?: false }

/** 一个已经开工的项目：真的立项记录、标准记录和版本库，三家用假命令顶替，群只用一个小替身。 */
async function project(setup: Setup = { progress: {} }) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'stage-'))), dir = join(home, '资料册'), place = setup.linked ? join(home, '别处', '资料册') : dir, key = 'dir:' + place
  const store = join(home, '立项'), id = randomUUID(), saved = join(store, id, 'case.json'), at = new Date(2026, 11, 1, 9).getTime(), first = firstMessage(id, at)
  clean.push(() => rm(home, { recursive: true, force: true }))
  for (const path of [join(home, 'bin'), dir, join(store, id)]) await mkdir(path, { recursive: true })
  for (const name of ['claude', 'codex-worker', 'agy-ask']) command(join(home, 'bin', name), checker)
  const answer = (said: unknown) => writeFile(join(home, '回答'), JSON.stringify(said)), write = (text: string) => writeFile(join(dir, '页面'), text)
  await answer([])
  await write('第一版')
  if (setup.linked) await symlink(home, join(home, '别处'))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=测试', '-c', 'user.email=test@users.noreply.github.com', '-c', 'commit.gpgSign=false', ...args],
    { cwd: dir, encoding: 'utf8', env: { HOME: home, PATH: process.env.PATH } })
  git('init', '-q')
  git('add', '.')
  git('commit', '-qm', '立项')
  const milestones = titles.slice(0, setup.stages ?? 3).map((title, i) => ({ id: randomUUID(), title, see: title, pass: [title + '看得到', title + '能用'], day: i + 1 }))
  const bots = [{ kind: 'lead', agent: 'claude' }, { kind: 'backend', agent: 'codex' }, ...setup.reviewer === false ? [] : [{ kind: 'review', agent: 'antigravity' }]].map(bot => ({ ...bot, name: bot.kind, duty: '', model: '', effort: '', write: true }))
  await writeFile(saved, JSON.stringify({ id, idea: '整理资料', at, stage: 'started', answers: [], questions: [], missing: [], seats: [], replies: {}, picks: {}, reports: {}, files: [], build: { done: 5 },
    proposal: { version: 1, title: '资料册', verdict: 'do', reason: '', cost: 0, goal: '', risk: '', days: { smooth: 3, steady: 5 }, milestones, bots, spares: [], done: [{ text: '资料找得到' }], skip: [], deliver: [], disputes: [], opinions: [], absent: [], changes: [], risks: [] },
    approved: { at, name: '资料册', dir: place, step: setup.progress?.passed?.length ?? 0, key, ...(setup.progress && { progress: { version: 1, passed: [], started: { 0: first }, ...setup.progress } }) } }))

  const state = { now: at + 60_000, folders: [] as string[], off: [] as string[], quotas: [] as AgentQuota[], online: undefined as { live: boolean; pending: number } | undefined, /** 用量到了哪条线。 */ limit: undefined as 'day' | 'task' | 'unread' | undefined, /** 群顶部现在看到的上限。 */ limits: { used: 0 } as LimitsView }
  const group = { /** 群读不到：不在了，或者 Claude Code 关着。 */ gone: false, busy: undefined as StageFacts['busy'], asks: 0, things: [] as StageFacts['things'], doer: ['claude'] as StageFacts['doer'], said: 'ok' as GroupSay, hold: undefined as Promise<void> | undefined, onSend: () => {},
    /** 这一阶段那件事，按首条消息的编号找。 */
    tasks: new Map<string, Omit<NonNullable<StageFacts['first']>, 'id'>>(setup.progress ? [[first, { state: 'done', round: first, summary: '样子做好了。' }]] : []),
    tried: 0, sent: [] as { id: string; tap: string; text: string }[], decided: [] as string[] }
  const env = { HOME: home, PATH: process.env.PATH }
  const cli = { root: async () => home, environment: () => env, refreshShellEnvironment: async () => env, available: async () => ({ binary: { path: join(home, 'bin/claude') }, state: { available: true }, env }) }
  const host = { home, cli, disabled: () => state.off, quotas: async () => state.quotas, now: () => state.now } as unknown as CheckHost
  const check = vi.fn(async (_key: string, _signal: AbortSignal) => undefined as { command: string; passed: boolean; text: string; at: number } | undefined)
  /** 每开一次都从存好的重新读，和重开监控台一样。 */
  const open = async () => {
    const committee = new Committee({ home, store, cli, notify: vi.fn(), changed: vi.fn(), now: () => state.now, disabled: () => [], quotas: async () => [], folders: async () => state.folders,
      groups: { registered: async () => true, registerProject: vi.fn(), returnProject: vi.fn(), say: vi.fn(), updateRoles: vi.fn() }, roles: { supported: async () => true, read: async () => null } })
    await committee.initialize()
    const book = await AcceptanceBook.load(join(home, '标准'))
    const groups: StageGroups = {
      facts: async (_key, first) => group.gone ? undefined : ({ busy: group.busy, asks: group.asks, things: group.things, doer: group.doer, ...(first && group.tasks.has(first) && { first: { id: first, ...group.tasks.get(first)! } }) }),
      book: async () => book, host: async () => host,
      send: async (_key, text, id, tap) => {
        group.onSend()
        group.tried++
        await group.hold
        if (group.said !== 'ok' || group.tasks.has(id)) return group.said
        group.tasks.set(id, { state: 'running', round: id })
        group.busy = 'main'
        group.sent.push({ id, tap, text })
        return 'ok'
      },
      decided: async (_key, question, choice, says) => { group.decided.push([question, choice, says].filter(Boolean).join(' / ')) },
    }
    const changed = vi.fn(), allow = vi.fn(async (_key: string, _task: string | undefined) => state.limit ? { state: 'blocked' as const, kind: state.limit, why: '' } : { state: 'ok' as const })
    const stages = new Stages({ committee, groups, home, now: () => state.now, changed, online: async () => state.online, check, allow, limits: async () => state.limits })
    clean.push(() => stages.shutdown(), () => committee.shutdown())
    const become = (expected: StageState) => vi.waitFor(async () => {
      const view = await stages.read(key)
      expect(view?.state).toBe(expected)
      return view!
    }, { timeout: 8000, interval: 20 })
    /** 他说一句、做完一轮、内容改成 text。 */
    const finish = async (text?: string) => {
      const [last] = [...group.tasks].at(-1)!
      if (text) await write(text)
      group.tasks.set(last, { state: 'done', round: randomUUID(), summary: text ?? '' })
      group.busy = undefined
      await stages.tick(key)
    }
    const review = async () => (await stages.review(key))!
    return { committee, book, stages, changed, allow, become, finish, review, pass: async () => stages.pass(key, (await review()).digest) }
  }
  const progress = async () => JSON.parse(await readFile(saved, 'utf8')).approved as { step: number; progress: StageProgress }
  /** 监控台关着时改掉存好的那份，和恢复备份一样。 */
  const rewrite = async (edit: (approved: { step: number; progress: StageProgress }) => void) => {
    const item = JSON.parse(await readFile(saved, 'utf8'))
    edit(item.approved)
    await writeFile(saved, JSON.stringify(item))
  }
  const asked = async () => (await readFile(join(home, '问过'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
  const question = () => readFile(join(home, '问题'), 'utf8')
  /** 通过以后下一阶段接着下达，不让页面等；这里等话真的交到群里。 */
  const tried = (times: number) => vi.waitFor(() => expect(group.tried).toBe(times), { timeout: 8000, interval: 10 })
  return { home, dir, git, key, saved, state, group, check, open, answer, write, progress, rewrite, asked, question, tried }
}
const unmet = (more = {}) => ({ state: 'unmet', text: '还不能用。', ...more }), unsure = (more = {}) => ({ state: 'unsure', text: '要亲自看。', ...more })
const lineOf = (review: StageReview, at: number) => review.acceptance.items[at]!.id

it('三个阶段从头走到结项，每往下一步都是他点的；群里说同意不算', async () => {
  const { key, group, open, progress, question, state, tried } = await project(), { stages, committee, become, finish, review, pass } = await open()
  await stages.tick(key)
  expect(await become('review')).toMatchObject({ step: 0, passed: [], task: [...group.tasks.keys()][0] })
  expect(await question()).toContain('这些标准说的是整个项目现在的样子')
  const seen = await review()
  expect(seen).toMatchObject({ kind: 'stage', step: 0, summary: '样子做好了。', things: [], loose: 0 })
  expect(seen.took).toEqual({})
  expect(seen.acceptance.items.map(line => [line.text, line.state])).toEqual([['样子看得到', 'met'], ['样子能用', 'met']])
  // 「我同意，进入下一阶段」在群里只是一句话：那件事多了一轮，阶段不动。
  await finish()
  expect(await become('review')).toMatchObject({ step: 0 })
  expect(group.sent).toEqual([])

  expect(await pass()).toEqual({ state: 'ok' })
  await become('doing')
  await tried(1)
  const started = (await progress()).progress.started
  expect(group.sent).toEqual([{ id: started[1], tap: 'pass', text: expect.stringMatching(/^请按「产品说明\.md」做第 2 阶段：找书。做完给我看，我确认前不进入下一阶段。\n\n做到什么算完\n- 找书看得到\n- 找书能用\n/u) }])
  expect(await committee.read()).not.toMatchObject({ cases: [{ approved: { progress: expect.anything() } }] })
  await finish('第二版')
  expect(await become('review')).toMatchObject({ step: 1, passed: [{ step: 0, noted: 0 }], task: started[1] })
  await pass()
  await tried(2)
  expect(group.sent[1]!.text).toMatch(/^请按「产品说明\.md」做第 3 阶段：能下单。做完给我看。\n/u)
  await finish('第三版')
  await become('review')
  expect(await pass()).toEqual({ state: 'ok' })

  expect(await become('final')).toMatchObject({ step: 3, passed: [{ step: 0 }, { step: 1 }, { step: 2 }] })
  // 最后一阶段通过以后下标不再往上走：旧版遇到越界，群顶部那一条会整条消失。
  expect((await progress()).step).toBe(2)
  expect(group.sent).toHaveLength(2)
  const final = await review()
  expect(final).toMatchObject({ kind: 'final', step: 2, acceptance: { items: [{ text: '资料找得到', state: 'met' }] } })
  expect(await stages.pass(key, final.digest)).toEqual({ state: 'changed' })
  state.now += 5
  expect(await stages.close(key, final.digest)).toEqual({ state: 'ok' })
  expect(await become('closed')).toMatchObject({ closed: { at: state.now, noted: [] } })
  expect(await stages.review(key)).toBeNull()
  expect(await stages.start(key)).toMatchObject({ state: 'failed' })
  expect(group.decided).toEqual(['第 1 阶段做完了，看结果 / 通过', '第 2 阶段做完了，看结果 / 通过', '第 3 阶段做完了，看结果 / 通过', expect.stringMatching(/^总验收 \/ 通过，结项 \/ 你通过了总验收/u)])
})

it('没做到、没法核对的，每一条都点过才能通过；先记着的带进以后和结项', async () => {
  const { key, group, answer, open, progress } = await project({ stages: 1, progress: {} }), { stages, become, review } = await open()
  await answer([unmet(), unsure()])
  await stages.tick(key)
  await become('review')
  const seen = await review(), [no, ask] = [lineOf(seen, 0), lineOf(seen, 1)]
  expect(seen.acceptance.items[0]).toMatchObject({ state: 'unmet', why: '还不能用。' })
  expect(await stages.pass(key, seen.digest)).toEqual({ state: 'blocked', why: '还有 2 条要你点一下。' })
  expect(await stages.reviewLine(key, '旧的', no, 'noted')).toEqual({ state: 'changed' })
  expect(await stages.reviewLine(key, seen.digest, no, '随便')).toMatchObject({ state: 'failed' })
  expect(await stages.reviewLine(key, seen.digest, '没有这条', 'seen')).toMatchObject({ state: 'failed' })
  expect(await stages.reviewLine(key, seen.digest, no, 'seen')).toEqual({ state: 'ok' })
  expect(await stages.reviewLine(key, seen.digest, no, 'noted')).toEqual({ state: 'ok' })
  expect(await stages.pass(key, seen.digest)).toEqual({ state: 'blocked', why: '还有 1 条要你点一下。' })
  await stages.reviewLine(key, seen.digest, ask, 'seen')
  // 点过几条不换摘要，页面上看到的还是同一份；重开以后点过的还在。
  const again = await open()
  expect(await again.review()).toMatchObject({ digest: seen.digest, took: { [no]: 'noted', [ask]: 'seen' } })
  await answer([])
  expect(await stages.pass(key, seen.digest)).toEqual({ state: 'ok' })
  expect((await progress()).progress.passed[0]!.lines).toEqual([{ text: '样子看得到', state: 'unmet', by: 'codex', took: 'noted' }, { text: '样子能用', state: 'unsure', took: 'seen' }])
  expect(await become('final')).toMatchObject({ passed: [{ noted: 1 }] })
  const final = await review()
  expect(final.noted).toEqual([{ step: 0, text: '样子看得到' }])
  await stages.close(key, final.digest)
  expect((await become('closed')).closed!.noted).toEqual(['样子看得到'])
  expect(group.decided[0]).toBe('第 1 阶段做完了，看结果 / 通过，1 条先记着：样子看得到')
})

it('看结果时内容又改了、主项目里有人在干、有题没答，都不能通过；另开的事在干不拦', async () => {
  const { key, group, open, write, progress } = await project(), { stages, become, review } = await open()
  await stages.tick(key)
  await become('review')
  const seen = await review()
  group.asks = 1
  expect(await review()).toMatchObject({ digest: seen.digest, blocked: '还有 1 道题等你答，答了再通过。' })
  expect(await stages.pass(key, seen.digest)).toMatchObject({ state: 'blocked' })
  group.asks = 0
  group.busy = 'main'
  expect(await stages.pass(key, seen.digest)).toMatchObject({ state: 'blocked', why: expect.stringContaining('还有活在干') })
  expect(await stages.recheck(key)).toMatchObject({ state: 'blocked' })
  group.busy = undefined
  await write('他自己又改了')
  expect(await stages.pass(key, seen.digest)).toEqual({ state: 'changed' })
  expect(await review()).toMatchObject({ stale: 'changed', loose: 1 })
  await stages.tick(key)
  // 他自己改的不自动重新核对，等他点。
  await become('changed')
  expect((await progress()).progress.passed).toEqual([])
  expect(await stages.recheck(key)).toEqual({ state: 'ok' })
  await become('review')
  const now = await review()
  expect(now.stale).toBeUndefined()
  group.busy = 'thing'
  group.things = [{ key: '另一件', title: '改颜色' }]
  expect(await review()).toMatchObject({ digest: now.digest, things: ['改颜色'] })
  expect(await stages.pass(key, now.digest)).toEqual({ state: 'ok' })
})

it('总负责的小结变了，旧页面不能通过，页面也跟着更新', async () => {
  const { key, group, open } = await project(), { stages, become, review, changed } = await open()
  await stages.tick(key)
  await become('review')
  const seen = await review(), [id, task] = [...group.tasks][0]!
  await stages.tick(key)
  changed.mockClear()
  group.tasks.set(id, { ...task, round: randomUUID(), summary: '更正：付款还是假的。' })
  await stages.tick(key)
  expect(changed).toHaveBeenCalledWith(key)
  expect(await stages.pass(key, seen.digest)).toEqual({ state: 'changed' })
  expect((await review()).summary).toBe('更正：付款还是假的。')
  // 没变的不再通知。
  await stages.tick(key)
  changed.mockClear()
  await stages.tick(key)
  expect(changed).not.toHaveBeenCalled()
})

it('总验收那一页列着的「先记着」也算在他看到的内容里', async () => {
  const at = (noted: boolean) => ({ passed: [{ step: 0, at: 5, digest: '旧', lines: [{ text: '样子能用', state: 'unmet' as const, ...(noted && { took: 'noted' as const }) }] }] })
  const digests = []
  for (const noted of [true, false]) {
    const { key, open, rewrite } = await project({ stages: 1, progress: at(noted) }), one = await open()
    await one.stages.tick(key)
    await one.become('final')
    const before = await one.review()
    await one.stages.shutdown()
    await rewrite(({ progress }) => Object.assign(progress, at(!noted)))
    const two = await open()
    await two.become('final')
    digests.push([before.digest, (await two.review()).digest])
  }
  for (const [before, after] of digests) expect(after).not.toBe(before)
})

it('这次的自动检查没通过：页面上写明，算进他看到的内容，不拦他通过；重开还在', async () => {
  const { key, open, check, state } = await project(), one = await open()
  check.mockResolvedValue({ command: '跑检查', passed: false, text: '3 条没过', at: state.now })
  await one.stages.tick(key)
  await one.become('review')
  const seen = await one.review()
  expect(seen.checkFailed).toBe(true)
  await one.stages.shutdown()
  const { stages, become, review } = await open()
  expect(await review()).toMatchObject({ checkFailed: true, digest: seen.digest })
  check.mockResolvedValue({ command: '跑检查', passed: true, text: '都过了', at: state.now })
  await stages.recheck(key)
  await vi.waitFor(async () => expect((await review()).checkFailed).toBeUndefined(), 8000)
  await become('review')
  expect(await stages.pass(key, seen.digest)).toEqual({ state: 'changed' })
  check.mockResolvedValue({ command: '跑检查', passed: false, text: '3 条没过', at: state.now })
  await stages.recheck(key)
  await vi.waitFor(async () => expect((await review()).checkFailed).toBe(true), 8000)
  await become('review')
  expect(await stages.pass(key, (await review()).digest)).toEqual({ state: 'ok' })
})

it('群暂时读不到时，点什么都写明读不到、要他做什么，不说内容变了；什么都没动', async () => {
  const { key, group, open, progress } = await project(), { stages, become, review } = await open()
  await stages.tick(key)
  await become('review')
  const { digest, acceptance } = await review(), before = await progress()
  group.gone = true
  const gone = { state: 'blocked', why: '现在读不到这个项目群。先看看设置里 Claude Code 是不是关着，打开以后再点一次。' }
  for (const answer of [stages.pass(key, digest), stages.close(key, digest), stages.reviewLine(key, digest, acceptance.items[0]!.id, 'seen'), stages.recheck(key), stages.start(key)]) expect(await answer).toEqual(gone)
  expect(await progress()).toEqual(before)
  group.gone = false
  expect(await stages.pass(key, digest)).toEqual({ state: 'ok' })
})

it('群暂时读不到时，不能当成那件事不在了、把正在做的阶段再下达一遍', async () => {
  const going = randomUUID(), { key, group, open, progress } = await project({ progress: { passed: [{ step: 0, at: 5, digest: '旧', lines: [] }], confirm: 'restored', started: { 1: going } } }), { stages } = await open()
  group.gone = true
  expect(await stages.setStep(key, 1)).toMatchObject({ state: 'blocked', why: expect.stringContaining('读不到这个项目群') })
  expect((await progress()).progress).toMatchObject({ confirm: 'restored', started: { 1: going } })
})

it('连点两下通过、点完马上退出再打开，下一阶段只下达一次', async () => {
  const { key, group, open, progress, tried } = await project(), one = await open()
  await one.stages.tick(key)
  await one.become('review')
  const { digest } = await one.review(), stuck = Promise.withResolvers<void>()
  group.hold = stuck.promise
  expect(await Promise.all([one.stages.pass(key, digest), one.stages.pass(key, digest)])).toEqual([{ state: 'ok' }, { state: 'changed' }])
  // 通过已经存好，话交出去还没回音就退出了。
  await tried(1)
  const next = (await progress()).progress.started[1]!
  group.hold = undefined
  const two = await open()
  expect(await two.become('idle')).toMatchObject({ step: 1 })
  expect(await Promise.all([two.stages.start(key), two.stages.start(key)])).toEqual([{ state: 'ok' }, { state: 'ok' }])
  await two.become('doing')
  // 退出前那一次其实也送到了：编号相同，群里还是一条。
  stuck.resolve()
  await one.stages.shutdown()
  expect(group.sent.map(({ id, tap }) => [id, tap])).toEqual([[next, 'start']])
})

it('送不到就停在没开始，写明原因，编号不变；用量到线照走查时那句写', async () => {
  const { key, group, open, state } = await project(), { stages, become, pass } = await open()
  await stages.tick(key)
  await become('review')
  group.said = 'limit'
  state.limits = { used: 10, day: 10, hit: { kind: 'day', used: 10, max: 10, digest: '' } }
  await pass()
  expect(await become('idle')).toMatchObject({ step: 1, why: '被用量上限挡住了，第 2 阶段先不开始。在下面选怎么办，或明天再点「开始」。' })
  group.said = 'signed-out'
  await stages.start(key)
  expect((await become('idle')).why).toBe('Claude Code 还没登录，登录以后再点「开始」。')
  // 别的事在干，不能把还没开始的写成正在做。
  group.busy = 'thing'
  await become('idle')
  group.busy = undefined
  group.said = 'ok'
  await stages.start(key)
  expect((await become('doing')).why).toBeUndefined()
  expect(group.sent).toHaveLength(1)
  expect(group.decided).toEqual(['第 1 阶段做完了，看结果 / 通过', '第 2 阶段：找书 / 开始'])
})

it.each([
  ['加过用量、改大了，没到线', { used: 5, day: 10 }], ['不限了', { used: 5 }], ['读不到用量，他点了这次继续', { used: null, day: 10, missed: true, hit: { kind: 'unread', used: 0, max: 10, digest: '', go: 'again' } }],
  ['只剩别的一件事到线', { used: 5, day: 10, task: 3, hit: { kind: 'task', task: '别的', used: 3, max: 3, digest: '' } }],
] as [string, LimitsView][])('下一阶段被用量上限挡住，不再挡着就把那句收走：%s', async (_, lifted) => {
  const { key, group, state, open } = await project(), { stages, become, pass } = await open(), hit = { kind: 'day', used: 10, max: 10, digest: '' } as const
  await stages.tick(key)
  await become('review')
  group.said = 'limit'
  state.limits = { used: 10, day: 10, hit }
  await pass()
  const why = expect.stringContaining('被用量上限挡住了')
  expect(await become('idle')).toMatchObject({ why })
  // 点的是「今天先停」、用量还没读完，都不算不挡了。
  for (const still of [{ used: 10, day: 10, hit: { ...hit, put: true } }, { used: null, day: 10, missed: true }] as LimitsView[]) {
    state.limits = still
    expect(await stages.read(key)).toMatchObject({ state: 'idle', why })
  }
  state.limits = lifted
  expect(await stages.read(key)).not.toHaveProperty('why')
  // 别的原因没送到的，和用量没关系，不收。
  group.said = 'signed-out'
  await stages.start(key)
  expect((await stages.read(key))?.why).toBe('Claude Code 还没登录，登录以后再点「开始」。')
})

it('升级前就开工的先问做到第几阶段，选错能重选；点开始之前没有助手动起来', async () => {
  const { key, group, open, progress, asked } = await project({}), { stages, committee, become } = await open()
  expect(await become('confirm')).toEqual({ state: 'confirm', step: 0, passed: [] })
  expect(await stages.review(key)).toBeNull()
  expect(await stages.start(key)).toMatchObject({ state: 'failed' })
  for (const step of [-1, 4, 1.5, '1', undefined]) expect(await stages.setStep(key, step)).toMatchObject({ state: 'failed' })
  expect(await stages.setStep(key, 2)).toEqual({ state: 'ok' })
  expect(await become('idle')).toMatchObject({ step: 2, repick: true, passed: [{ step: 0, old: true }, { step: 1, old: true }] })
  expect(committee.forGroup(key)!.step).toBe(2)
  expect(await stages.repick(key)).toEqual({ state: 'ok' })
  await become('confirm')
  expect(await stages.setStep(key, 1)).toEqual({ state: 'ok' })
  expect(await become('idle')).toMatchObject({ step: 1, passed: [{ step: 0 }] })
  await stages.tick(key)
  expect([group.sent, await asked()]).toEqual([[], []])
  await stages.start(key)
  expect((await become('doing')).repick).toBeUndefined()
  expect(await stages.repick(key)).toMatchObject({ state: 'blocked' })
  expect(await stages.setStep(key, 0)).toMatchObject({ state: 'failed' })
  expect(group.sent).toEqual([{ id: (await progress()).progress.started[1], tap: 'start', text: expect.stringContaining('第 2 阶段：找书') }])
  expect(group.decided).toEqual(['现在做到第几阶段 / 第 3 阶段：能下单', '现在做到第几阶段 / 第 2 阶段：找书', '第 2 阶段：找书 / 开始'])
})

it.each([{ version: 2 }, { passed: '坏了' }, { passed: [{ step: 1, at: 1, digest: '', lines: [] }] }, { started: { 9: '编号' } }, { closedAt: '昨天' }])('记录里的进度看不懂时，项目还在，先问做到第几阶段（%j）', async broken => {
  const { key, saved, open } = await project({ progress: broken as never }), { committee, become } = await open()
  expect(committee.forGroup(key)).toBeDefined()
  // 找备份时算坏的：取回这一份，进度还是没有。
  const value = JSON.parse(await readFile(saved, 'utf8')), id = basename(dirname(saved)), { progress: _progress, ...approved } = value.approved
  expect([validCase({ ...value, approved }, id), validCase(value, id)]).toEqual([true, false])
  expect(await become('confirm')).toMatchObject({ passed: [] })
})

it('进度看不懂的，先把原来那份另存一份才往下写，写明是哪份读不出来；另存不成就不写', async () => {
  const { home, key, saved, open } = await project({ progress: { version: 2, passed: [{ step: 0, at: 1, digest: '新', lines: [{ text: '样子能用', state: 'unmet', took: 'noted' }] }] } as never }), { stages, committee } = await open()
  const original = await readFile(saved, 'utf8'), folder = dirname(saved), kept = async () => (await readdir(folder)).filter(name => name.startsWith('case.json.broken-'))
  expect(await committee.broken(key)).toEqual([{ state: 'broken', id: relative(home, saved).replace('立项/', 'committee/'), what: '阶段进度', effect: expect.stringContaining('现在做到第几阶段') }])
  await chmod(folder, 0o500)
  expect(await stages.setStep(key, 1)).toMatchObject({ state: 'failed' })
  await chmod(folder, 0o700)
  expect([await readFile(saved, 'utf8'), await kept()]).toEqual([original, []])
  await stages.setStep(key, 1)
  expect(await Promise.all((await kept()).map(name => readFile(join(folder, name), 'utf8')))).toEqual([original])
  expect(await committee.broken(key)).toEqual([])
  await stages.repick(key)
  expect(await kept()).toHaveLength(1)
})

it.each(['', '{}'])('立项记录整份坏了（%j）：认得出是哪个项目的写在那个项目里，认不出的单独列；原文件不动', async text => {
  const { dir, key, saved, state, open } = await project()
  await writeFile(saved, text)
  // 建到一半就退出的，只有文件夹、没有记录，不算坏了。
  await mkdir(join(dirname(dirname(saved)), randomUUID()))
  const { committee, stages } = await open(), one = { state: 'broken', id: 'committee/' + basename(dirname(saved)) + '/case.json', what: '立项书', effect: expect.any(String) }
  state.folders = [dir]
  expect([await committee.broken(key), await committee.lost()]).toEqual([[], [one]])
  await writeFile(join(dir, '.git/monitor-case'), basename(dirname(saved)))
  expect([await committee.broken(key), await committee.lost(), await committee.broken('dir:/别的')]).toEqual([[one], [], []])
  expect(await stages.read(key)).toBeUndefined()
  expect(await readFile(saved, 'utf8')).toBe(text)
})

it('往下推的每一次，标准和进度都真的写进磁盘了才下达', async () => {
  const { key, group, open, tried } = await project({ progress: {}, stages: 2 }), { stages, become, review, finish } = await open()
  await stages.tick(key)
  await become('review')
  const { digest } = await review()
  disk.length = 0
  group.onSend = () => disk.push('下达')
  await stages.pass(key, digest)
  await tried(1)
  const upTo = disk.slice(0, disk.indexOf('下达'))
  expect(upTo.slice(0, 6)).toEqual(['写进磁盘 标准', '换上 标准', '文件夹', '写进磁盘 case.json', '换上 case.json', '文件夹'])
  await finish()
  await become('review')
  await stages.pass(key, (await review()).digest)
  await become('final')
  const final = await review()
  disk.length = 0
  await stages.close(key, final.digest)
  expect(disk).toEqual(['写进磁盘 标准', '换上 标准', '文件夹', '写进磁盘 case.json', '换上 case.json', '文件夹'])
})

it('选阶段、开始也一样：标准和进度都写进磁盘了才下达', async () => {
  const { key, group, open, tried } = await project({}), { stages } = await open(), both = ['写进磁盘 标准', '换上 标准', '文件夹', '写进磁盘 case.json', '换上 case.json', '文件夹']
  disk.length = 0
  await stages.setStep(key, 1)
  expect(disk).toEqual(both)
  disk.length = 0
  group.onSend = () => disk.push('下达')
  await stages.start(key)
  await tried(1)
  expect(disk.slice(0, 6)).toEqual(both)
  expect(disk.indexOf('下达')).toBeGreaterThan(5)
})

it('装回 5.46.0 用过再装回来，走到哪一步、先记着的都还在：旧版不认识进度，整份原样存回', async () => {
  const passed = [{ step: 0, at: 5, digest: '旧', lines: [{ text: '样子能用', state: 'unmet' as const, took: 'noted' as const }] }], going = randomUUID()
  const { key, group, open, saved, progress } = await project({ progress: { passed, started: { 1: going }, repick: 'restored', before: { passed, started: {} } } }), before = (await progress()).progress
  group.tasks.set(going, { state: 'done', round: '上一句' })
  // 5.46.0 改一次岗位分工：只动 approved.bots，别的照读进来的存。
  const item = JSON.parse(await readFile(saved, 'utf8'))
  expect(item.approved.step).toBeLessThan(item.proposal.milestones.length)
  item.approved.bots = item.proposal.bots
  await writeFile(saved, JSON.stringify(item))
  const { become } = await open()
  expect(await become('checking')).toMatchObject({ step: 1, passed: [{ noted: 1 }], repick: true })
  expect((await progress()).progress).toEqual(before)
})

it('选「都做完了」接着核对整个项目，等总验收', async () => {
  const { key, group, open } = await project({}), { stages, become, review } = await open()
  await stages.setStep(key, 3)
  expect(await become('final')).toMatchObject({ step: 3, passed: [{ old: true }, { old: true }, { old: true }] })
  expect(await review()).toMatchObject({ kind: 'final', noted: [], acceptance: { items: [{ text: '资料找得到', state: 'met' }] } })
  expect(group.sent).toEqual([])
})

it('误选「都做完了」也能重选，正在跑的总验收核对先停下；结项以后不行', async () => {
  const { key, open, answer, asked, progress } = await project({}), { stages, become, review } = await open()
  await answer('挂起')
  await stages.setStep(key, 3)
  await vi.waitFor(async () => expect(await asked()).toHaveLength(1), 8000)
  expect((await stages.read(key))!.repick).toBe(true)
  expect(await stages.repick(key)).toEqual({ state: 'ok' })
  expect(stages.count).toBe(0)
  await become('confirm')
  await answer([])
  await stages.setStep(key, 3)
  await become('final')
  expect(await stages.close(key, (await review()).digest)).toEqual({ state: 'ok' })
  expect((await become('closed')).repick).toBeUndefined()
  expect((await progress()).progress).not.toHaveProperty('before')
  expect(await stages.repick(key)).toMatchObject({ state: 'blocked' })
})

it('刚从备份恢复的也要他说一声，核对过、先记着的那几条不丢', async () => {
  const lines = [{ text: '样子看得到', state: 'unmet' as const, took: 'noted' as const }], passed = [{ step: 0, at: 5, digest: '旧', lines }]
  const { key, open } = await project({ progress: { passed, confirm: 'restored', started: { 1: randomUUID() } } }), { stages, become } = await open()
  expect(await become('confirm')).toMatchObject({ step: 1, restored: true })
  await stages.setStep(key, 2)
  expect((await become('idle')).passed).toEqual([{ step: 0, at: 5, noted: 1 }, { step: 1, at: expect.any(Number), noted: 0, old: true }])
  await stages.repick(key)
  expect(await become('confirm')).toMatchObject({ restored: true })
})

it.each([0, 1, 3])('恢复以后先选错（选成第 %i 个）再重选，以前通过的结论和先记着的几条原样还在', async wrong => {
  const line = (text: string) => [{ text, state: 'unmet' as const, took: 'noted' as const }]
  const passed = [{ step: 0, at: 5, digest: '旧一', lines: line('样子看得到') }, { step: 1, at: 6, digest: '旧二', lines: line('找书能用') }]
  const { key, open, progress, tried } = await project({ progress: { passed, confirm: 'restored', started: { 2: randomUUID() } } })
  const one = await open()
  expect(await one.stages.setStep(key, wrong)).toEqual({ state: 'ok' })
  expect(await one.stages.repick(key)).toEqual({ state: 'ok' })
  await one.stages.shutdown()
  // 中间重开一次也一样。
  const { stages, become } = await open()
  expect(await become('confirm')).toMatchObject({ restored: true })
  expect(await stages.setStep(key, 2)).toEqual({ state: 'ok' })
  expect((await progress()).progress.passed).toEqual(passed)
  expect((await become('idle')).passed).toEqual([{ step: 0, at: 5, noted: 1 }, { step: 1, at: 6, noted: 1 }])
  await stages.start(key)
  await tried(1)
  expect((await progress()).progress).not.toHaveProperty('before')
  expect((await progress()).progress.passed).toEqual(passed)
})

it('重选时选回正在做的那个阶段、那件事还在群里的，接着做，不再下达一遍', async () => {
  const going = randomUUID(), passed = [{ step: 0, at: 5, digest: '旧', lines: [] }]
  const { key, group, open, progress } = await project({ progress: { passed, confirm: 'restored', started: { 1: going } } }), { stages, become } = await open()
  group.tasks.set(going, { state: 'done', round: '上一句', summary: '找书做好了。' })
  await stages.setStep(key, 0)
  await become('idle')
  await stages.repick(key)
  expect(await stages.setStep(key, 1)).toEqual({ state: 'ok' })
  expect(await become('review')).toMatchObject({ step: 1, task: going })
  expect((await progress()).progress.started).toEqual({ 1: going })
  expect(group.sent).toEqual([])
})

it('重选以后，那一阶段、后面的和总验收以前的结论、逐条点过的都不算数；标准原文和用量留着', async () => {
  const { key, group, open, answer, asked, progress, rewrite } = await project(), one = await open()
  await answer([unmet(), unsure()])
  await one.stages.tick(key)
  await one.become('review')
  const seen = await one.review()
  for (const at of [0, 1]) await one.stages.reviewLine(key, seen.digest, lineOf(seen, at), 'seen')
  for (const id of ['stage:1', 'final']) Object.assign(one.book.stage(id, ['以前核对过的']), { checkedAt: 1, stamp: '旧', round: '旧', by: 'codex', why: '旧', took: { 旧: 'seen' }, looks: { 旧: { kind: 'site' } }, checkFailed: true, costs: [{ id: '甲', at: 1, agent: 'codex', tokens: 9 }] })
  await one.book.save()
  await one.stages.shutdown()
  await rewrite(({ progress }) => { progress.confirm = 'restored' })
  group.tasks.clear()
  const { stages, book, become, finish, review, pass } = await open()
  expect(await stages.setStep(key, 0)).toEqual({ state: 'ok' })
  for (const id of ['stage:1', 'final']) {
    const { items, original, seen, doer, costs, ...rest } = book.get(id)
    expect([items, costs, rest]).toEqual([[{ id: expect.any(String), text: '以前核对过的', state: 'open' }], [expect.objectContaining({ tokens: 9 })], {}])
  }
  await become('idle')
  await stages.start(key)
  expect((await progress()).progress.started[0]).toBe(group.sent[0]!.id)
  await finish()
  await become('review')
  // 内容一个字没变，也重新核对一次，重新点过才能通过。
  expect(await asked()).toHaveLength(2)
  const again = await review()
  expect(again).toMatchObject({ took: {}, acceptance: { items: seen.acceptance.items.map(({ id, text }) => ({ id, text })) } })
  expect(await pass()).toEqual({ state: 'blocked', why: '还有 2 条要你点一下。' })
})

it.each([{ before: [] }, { before: { passed: [{ step: 1, at: 1, digest: '', lines: [] }], started: {} } }, { before: { passed: [], started: { 9: '编号' } } }])('选之前留的那份看不懂，整份进度都当看不懂（%j）', async broken => {
  const { key, open } = await project({ progress: { repick: 'old', ...broken } as never }), { become } = await open()
  await become('confirm')
})

it('自动核对只跟着他在那件事里说的话走；内容没变不重复核对', async () => {
  const { key, open, write, asked } = await project(), { stages, become, finish } = await open()
  await stages.tick(key)
  await become('review')
  await finish()
  await become('review')
  expect(await asked()).toHaveLength(1)
  await write('别的事合回来了')
  await stages.tick(key)
  await become('changed')
  expect(await asked()).toHaveLength(1)
  await finish('照他说的又改了')
  await become('review')
  expect(await asked()).toHaveLength(2)
})

it('核对时又开始干活先停下，做完自动再核对；他点停下的不自动再来', async () => {
  const { home, key, group, open, answer, asked } = await project(), { stages, book, become, finish, review } = await open()
  await answer('挂起')
  await stages.tick(key)
  await vi.waitFor(async () => expect(await asked()).toHaveLength(1), 8000)
  expect(await become('checking')).toMatchObject({ step: 0 })
  // 断电、强制退出来不及补：开始核对时就先写好了原因。
  const half = join(home, '断电时的标准')
  await writeFile(half, await readFile(join(home, '标准')))
  expect((await AcceptanceBook.load(half)).get('stage:0')).toMatchObject({ why: cutShort, items: [{ state: 'open' }, { state: 'open' }] })
  group.busy = 'main'
  await stages.tick(key)
  await become('doing')
  expect(book.get('stage:0').round).toBeUndefined()
  await answer([])
  await finish()
  await become('review')
  expect(await asked()).toHaveLength(2)

  await answer('挂起')
  await finish('又一版')
  await vi.waitFor(async () => expect(await asked()).toHaveLength(3), 8000)
  await stages.halt(key)
  await stages.tick(key)
  expect(await become('unchecked')).toMatchObject({ why: '你停下了核对。' })
  // 没核对成，上一次的结论还在，页面能照着写「是改动之前的」。
  expect(await review()).toMatchObject({ stale: 'unchecked', acceptance: { items: [{ state: 'met' }, { state: 'met' }] } })
  expect(await asked()).toHaveLength(3)
})

/** 拔掉放项目的外接硬盘，插回来。 */
const unplug = (dir: string) => rename(dir, dir + '-拔掉了'), plug = (dir: string) => rename(dir + '-拔掉了', dir)
const away = { state: 'blocked', why: '找不到这个项目的文件夹了，把硬盘接上，或把文件夹放回原处再点。' }

it('项目文件夹不在了，算这次没读成：点什么都写明找不到文件夹，结论不动；放回来照旧', async () => {
  const { dir, key, open, asked, group, progress } = await project(), { stages, book, become, review } = await open()
  await stages.tick(key)
  await become('review')
  const { digest, acceptance: { items: [line] } } = await review(), before = structuredClone(book.get('stage:0')), saved = await progress()
  await unplug(dir)
  await expect(stages.read(key)).rejects.toThrow()
  await stages.tick(key)
  for (const act of [() => stages.recheck(key), () => stages.pass(key, digest), () => stages.close(key, digest), () => stages.start(key), () => stages.reviewLine(key, digest, line!.id, 'seen')]) expect(await act()).toEqual(away)
  expect(book.get('stage:0')).toEqual(before)
  expect(await progress()).toEqual(saved)
  await plug(dir)
  expect((await stages.read(key))?.state).toBe('review')
  expect((await review()).digest).toBe(digest)
  expect(await asked()).toHaveLength(1)
  expect(group.sent).toEqual([])
})

it('阶段做完时项目文件夹不在：自动核对不开始，也不算用掉，放回来照常核对', async () => {
  const { dir, key, open, asked } = await project(), { stages, book, become } = await open()
  await unplug(dir)
  await stages.tick(key)
  await stages.tick(key)
  expect(book.get('stage:0').round).toBeUndefined()
  expect(stages.count).toBe(0)
  await plug(dir)
  await become('review')
  expect(await asked()).toHaveLength(1)
})

it.each([['头一次核对', false], ['已经有结论，他又点了重新核对', true]] as const)('核对到一半项目文件夹不在了（%s）：这次不算，放回来接着', async (_, had) => {
  const { dir, key, open, asked, answer, home } = await project(), { stages, book, become } = await open()
  if (had) { await stages.tick(key); await become('review') }
  await answer('挂起')
  if (had) await stages.recheck(key)
  else await stages.tick(key)
  await vi.waitFor(async () => expect(await asked()).toHaveLength(had ? 2 : 1), 8000)
  const { pid } = JSON.parse(await readFile(join(home, '挂着'), 'utf8')) as { pid: number }
  await unplug(dir)
  process.kill(pid)
  await vi.waitFor(() => expect(stages.count).toBe(0), 8000)
  expect(book.get('stage:0').why).toBeUndefined()
  await answer([])
  await plug(dir)
  await become('review')
  // 结论还在、内容没变的，不用再花一次。
  expect(await asked()).toHaveLength(2)
})

it('项目文件夹还在、里面的版本记录读不出来，照旧写没核对出来', async () => {
  const { dir, key, open } = await project(), { stages, become } = await open()
  await stages.tick(key)
  await become('review')
  await rename(join(dir, '.git'), join(dir, '版本记录'))
  await stages.tick(key)
  expect(await become('unchecked')).toMatchObject({ why: '现在读不到项目的内容。' })
  expect(await stages.recheck(key)).toEqual({ state: 'ok' })
  await vi.waitFor(async () => expect((await stages.read(key))?.why).toBe('项目的内容读不全，或者记录没存上，没能核对。'), 8000)
})

it('项目文件夹不在时不能选阶段：选了页面也变不过来；已经结项的不看文件夹', async () => {
  const old = await project({ progress: undefined }), one = await old.open()
  await unplug(old.dir)
  expect((await one.stages.read(old.key))?.state).toBe('confirm')
  expect(await one.stages.setStep(old.key, 1)).toEqual(away)
  expect((await one.stages.read(old.key))?.state).toBe('confirm')
  const line = { step: 0, at: 1, digest: '旧', lines: [] }, done = await project({ stages: 1, progress: { passed: [line], final: { at: 2, digest: '旧', lines: [] }, closedAt: 2 } }), two = await done.open()
  await unplug(done.dir)
  expect((await two.stages.read(done.key))?.state).toBe('closed')
})

it('项目文件夹不在了：上线那边也算这次没读成，不说成没有上线步骤、没有新改动；放回来照旧。已经结项的照常给，不一直算没读全', async () => {
  const line = { step: 0, at: 1, digest: '旧', lines: [] }
  const releasesOf = async (one: Awaited<ReturnType<typeof project>>) => {
    const { stages } = await one.open()
    await writeFile(join(one.dir, '项目命令.json'), JSON.stringify({ version: 1, release: { run: 'true', say: '传上去' } }))
    one.git('add', '.')
    one.git('commit', '-qm', '写了上线步骤')
    return new Releases({ root: one.home, home: one.home, store: new ProjectStore(one.home), now: () => 1, project: async () => ({ dir: one.dir, things: [] }), unmet: key => stages.unmet(key) } as unknown as ReleaseHost)
  }
  const going = await project(), releases = await releasesOf(going)
  await unplug(going.dir)
  await expect(releases.commands(going.key)).rejects.toThrow()
  await expect(releases.read(going.key)).rejects.toThrow()
  await plug(going.dir)
  expect(await releases.commands(going.key)).toMatchObject({ state: 'ok' })
  expect(await releases.read(going.key)).toMatchObject({ pending: 2 })
  const done = await project({ stages: 1, progress: { passed: [line], final: { at: 2, digest: '旧', lines: [] }, closedAt: 2 } }), closed = await releasesOf(done)
  await unplug(done.dir)
  expect(await closed.commands(done.key)).toEqual({ state: 'missing' })
  expect(await closed.read(done.key)).toEqual({ pending: 0, history: [] })
})

it('先找没动过手的核对；三家都动过手由审查岗核对，每条都要他看过', async () => {
  const { key, group, open, answer, asked, question, check, state } = await project(), { stages, become, review, pass } = await open()
  group.doer = ['codex']
  await answer({ claude: '用完' })
  await stages.tick(key)
  await become('review')
  expect(await asked()).toEqual(['claude', 'agy-ask'])
  expect((await review()).partial).toBeUndefined()
  group.doer = ['claude', 'codex', 'antigravity']
  check.mockResolvedValue({ command: '跑检查', passed: true, text: '12 条都过', at: state.now })
  await answer([{ proof: 1 }])
  await stages.recheck(key)
  await become('checking')
  await become('review')
  expect((await asked()).slice(2)).toEqual(['agy-ask'])
  expect(await question()).toContain('12 条都过')
  const seen = await review()
  // 监控台亲自跑出来的那条不用再看，核对的助手自己参与过的要看。
  expect(seen).toMatchObject({ partial: true, acceptance: { items: [{ proof: [{ by: 'monitor' }] }, { proof: [{ by: 'antigravity' }] }] } })
  expect(seen.acceptance.items.map(line => needsLook(seen, line.id))).toEqual([false, true])
  expect(await pass()).toEqual({ state: 'blocked', why: '还有 1 条要你点一下。' })
})

it.each([
  ['看不懂', '核对的助手交回的结果看不懂，再核对一次试试。', 2],
  ['用完', '能核对的助手额度用完了，等恢复以后再核对。', 2],
  ['关着', '能核对的助手现在都用不了，过一会儿再核对。', 0],
] as const)('三家%s时写明没核对成的原因，不当成核对过', async (mode, why, times) => {
  const { key, open, answer, asked, state } = await project(), { stages, become, review, pass } = await open()
  if (mode === '关着') state.off = ['codex', 'claude', 'antigravity']
  await answer(mode)
  await stages.tick(key)
  expect((await become('unchecked')).why).toBe(why)
  expect(await asked()).toHaveLength(times)
  expect(await review()).toMatchObject({ stale: 'unchecked' })
  expect(await pass()).toEqual({ state: 'changed' })
})

it.each([['day', '被用量上限挡住了，还没核对。'], ['task', '被用量上限挡住了，还没核对。'], ['unread', '现在读不到用量，还没核对。']] as const)('用量到线（%s）不自动开始核对，写明原因；加了用量接着核，他自己点重新核对不问', async (kind, why) => {
  const { key, group, open, state, asked } = await project(), { stages, allow, become, finish, review } = await open(), first = [...group.tasks.keys()][0]
  state.limit = kind
  await stages.tick(key)
  expect((await become('unchecked')).why).toContain(why)
  expect(allow).toHaveBeenLastCalledWith(key, first)
  expect(await review()).toMatchObject({ stale: 'unchecked' })
  expect(await asked()).toEqual([])
  state.limit = undefined
  await stages.tick(key)
  await become('review')
  expect(await asked()).toHaveLength(1)
  state.limit = kind
  await finish('又一版')
  expect((await become('unchecked')).why).toContain(why)
  expect(await stages.recheck(key)).toEqual({ state: 'ok' })
  await become('review')
  expect(await asked()).toHaveLength(2)
})

it('正在核对的、正在往群里发的都算数；退出时停下核对', async () => {
  const { key, group, open, answer, asked, tried } = await project(), { stages, become, pass } = await open(), stuck = Promise.withResolvers<void>()
  expect(stages.count).toBe(0)
  await stages.tick(key)
  await become('review')
  expect(stages.count).toBe(0)
  group.hold = stuck.promise
  await pass()
  await tried(1)
  expect(stages.count).toBe(1)
  stuck.resolve()
  await vi.waitFor(() => expect(stages.count).toBe(0), 8000)
  await answer('挂起')
  group.tasks.set([...group.tasks.keys()].at(-1)!, { state: 'done', round: '又一句' })
  group.busy = undefined
  await stages.tick(key)
  await vi.waitFor(async () => expect(await asked()).toHaveLength(2), 8000)
  expect(stages.count).toBe(1)
  await stages.shutdown()
  expect(stages.count).toBe(0)
})

it('标准记录读不出来：不能核对也不能通过，原文件不动', async () => {
  const { home, key, open } = await project()
  await writeFile(join(home, '标准'), '{坏了')
  const { stages, become } = await open()
  await stages.tick(key)
  expect((await become('unchecked')).why).toBe('标准记录读不出来，现在不能核对，也不能通过。')
  expect(await stages.review(key)).toBeNull()
  expect(await stages.pass(key, '随便')).toMatchObject({ state: 'blocked' })
  expect(await stages.recheck(key)).toMatchObject({ state: 'blocked' })
  expect(await readFile(join(home, '标准'), 'utf8')).toBe('{坏了')
})

it('要等上线才看得出的先请他上线；上了线就来看结果', async () => {
  const { key, open, answer, state } = await project(), { stages, become, review } = await open()
  await answer([{}, unsure({ look: 'site' })])
  state.online = { live: false, pending: 1 }
  await stages.tick(key)
  await become('release')
  // 上线清单上不写「几条没做到」：那一条本来就要等上线。
  expect(await stages.unmet(key)).toBeUndefined()
  state.online = { live: true, pending: 0 }
  await become('review')
  expect(await stages.unmet(key)).toEqual({ step: 0, unmet: 0 })
  const seen = await review()
  expect(seen.looks).toEqual({ [lineOf(seen, 1)]: { kind: 'site' } })
  await answer([unmet(), unsure({ look: 'site' })])
  await stages.recheck(key)
  await vi.waitFor(async () => expect(await stages.unmet(key)).toEqual({ step: 0, unmet: 1 }), 8000)
})

it.each([
  ['没给依据', {}, '还不能用。'],
  ['行号超出文件', { proof: { path: '页面', start: 90, end: 91 } }, '还不能用。'],
  ['说明里带文件名', { text: 'pay.ts 里没接上。', proof: { path: '页面', start: 1, end: 1 } }, '没做到'],
])('核对说没做到、去处又写了网站的（%s），不当成等上线：先请他看结果，原话留着', async (_how, more, says) => {
  const { key, open, answer, state } = await project(), { stages, become, review } = await open()
  await answer([unmet({ proof: null, look: 'site', ...more }), unsure({ look: 'site' })])
  state.online = { live: false, pending: 1 }
  await stages.tick(key)
  await become('review')
  expect(await stages.unmet(key)).toEqual({ step: 0, unmet: 1 })
  const seen = await review()
  expect(seen.acceptance.items[0]).toMatchObject({ state: 'unsure', why: expect.stringContaining(says) })
  expect(JSON.stringify(seen)).not.toContain('pay.ts')
  expect(seen.looks).toEqual({ [lineOf(seen, 1)]: { kind: 'site' } })
})

it.each([
  ['没给依据', { proof: null }],
  ['说明里带文件名', { text: 'pay.ts 里做好了。' }],
])('核对说做到了却拿不出依据、去处又写了网站的（%s），也不当成等上线：先请他看结果', async (_how, more) => {
  const { key, open, answer, state } = await project(), { stages, become, review } = await open()
  await answer([{ look: 'site', ...more }, unsure({ look: 'site' })])
  state.online = { live: false, pending: 1 }
  await stages.tick(key)
  await become('review')
  expect(await stages.unmet(key)).toEqual({ step: 0, unmet: 1 })
  const seen = await review()
  expect(seen.acceptance.items[0]).toMatchObject({ state: 'unsure' })
  expect(seen.looks).toEqual({ [lineOf(seen, 1)]: { kind: 'site' } })
})

it('结项以后阶段不再变，合回来一件、又提交一次，也叫页面重新取：线上差几处要跟着换', async () => {
  const { key, open, state } = await project({ stages: 1, progress: {} }), { stages, changed, become, pass, review } = await open()
  state.online = { live: true, pending: 0 }
  await stages.tick(key)
  await become('review')
  expect(await pass()).toEqual({ state: 'ok' })
  await become('final')
  expect(await stages.close(key, (await review()).digest)).toEqual({ state: 'ok' })
  await become('closed')
  await stages.tick(key)
  changed.mockClear()
  await stages.tick(key)
  expect(changed).not.toHaveBeenCalled()
  state.online = { live: false, pending: 1 }
  await stages.tick(key)
  expect(changed.mock.calls).toEqual([[key]])
  state.online = { live: false, pending: 2 }
  await stages.tick(key)
  await stages.tick(key)
  expect(changed).toHaveBeenCalledTimes(2)
})

it('线上那一栏读不出来，阶段变了照样叫页面重新取', async () => {
  const { key, open, state, write } = await project(), { stages, changed, become } = await open()
  await stages.tick(key)
  await become('review')
  await stages.tick(key)
  changed.mockClear()
  Object.defineProperty(state, 'online', { get() { throw new Error('读不出来') } })
  await write('又改了')
  await stages.tick(key)
  expect(changed.mock.calls).toEqual([[key]])
  await become('changed')
})

it('还有明确没做到的，先请他看结果；都点过了才请他上线', async () => {
  const { key, open, answer, state } = await project(), { stages, become, review } = await open()
  await answer([unmet(), unsure({ look: 'site' })])
  state.online = { live: false, pending: 1 }
  await stages.tick(key)
  await become('review')
  const seen = await review()
  await stages.reviewLine(key, seen.digest, lineOf(seen, 0), 'noted')
  await become('release')
})

it('三家都动过手时，助手自己跑的检查只当依据，做到了也要他看', async () => {
  const { dir, home, key, group, open, answer, question, state } = await project(), { stages, book, become, review } = await open()
  group.doer = ['claude', 'codex', 'antigravity']
  book.get('那件事').observed = [{ commandId: '甲', passed: true, partial: true, scope: '测试', stamp: (await codeState(dir, home)).stamp,
    proof: { kind: 'test', by: 'monitor', at: state.now, text: '这次改动的检查通过了。', raw: '跑一部分\n3 条都过' } }]
  await answer([{ proof: 1 }])
  await stages.tick(key)
  await become('review')
  expect(await question()).toContain('3 条都过')
  const seen = await review()
  expect(seen).toMatchObject({ partial: true, acceptance: { items: [{ state: 'met', proof: [{ kind: 'test', by: 'antigravity' }] }, {}] } })
  expect(seen.acceptance.items.map(line => needsLook(seen, line.id))).toEqual([true, true])
})

it('三家都动过手、又没有审查岗时，照固定顺序找一家来核，每条都要他看', async () => {
  const { key, group, open, asked } = await project({ progress: {}, reviewer: false }), { stages, become, review } = await open()
  group.doer = ['claude', 'codex', 'antigravity']
  await stages.tick(key)
  await become('review')
  expect(await asked()).toEqual(['codex-worker'])
  const seen = await review()
  expect(seen.partial).toBe(true)
  expect(seen.acceptance.items.map(line => needsLook(seen, line.id))).toEqual([true, true])
})

it.each([
  ['只开着干活的那一家', ['codex', 'antigravity'], ['claude'], undefined, 'claude'],
  ['没动过手的那家关着，又没有审查岗', ['antigravity'], ['claude', 'codex'], false, 'codex-worker'],
  ['审查岗就是关着的那家', ['antigravity'], ['claude', 'codex'], undefined, 'codex-worker'],
  ['三家都动过手，排在前面的关着', ['codex'], ['claude', 'codex', 'antigravity'], false, 'claude'],
] as const)('设置里关掉的不算能核对的：%s，仍找得到一家来核，每条都要他看', async (_how, off, doer, reviewer, by) => {
  const { key, group, open, asked, state } = await project({ progress: {}, ...(reviewer === false && { reviewer }) }), { stages, become, review } = await open()
  state.off = [...off]
  group.doer = [...doer]
  await stages.tick(key)
  await become('review')
  expect(await asked()).toEqual([by])
  const seen = await review()
  expect(seen.partial).toBe(true)
  expect(seen.acceptance.items.map(line => needsLook(seen, line.id))).toEqual([true, true])
})

it.each([
  ['额度用完', { quotas: [{ agent: 'antigravity', state: 'out' }] as AgentQuota[] }, ['claude', 'codex'], '能核对的助手额度用完了，等恢复以后再核对。'],
  ['是 Claude、群那边因为额度用完把它算成不能用', { off: ['claude'] }, ['codex', 'antigravity'], '能核对的助手现在都用不了，过一会儿再核对。'],
] as const)('没动过手的那家只是%s，仍等它恢复，不改找动过手的', async (_how, more, doer, why) => {
  const { key, group, open, asked, state } = await project({ progress: {}, reviewer: false }), { stages, become } = await open()
  Object.assign(state, more)
  group.doer = [...doer]
  await stages.tick(key)
  expect((await become('unchecked')).why).toBe(why)
  expect(await asked()).toEqual([])
})

it('三家都动过手时，做到了但他还没看过的，也先请他看；都点过了才请他上线', async () => {
  const { key, group, open, answer, state } = await project(), { stages, become, review } = await open()
  group.doer = ['claude', 'codex', 'antigravity']
  await answer([{}, unsure({ look: 'site' })])
  state.online = { live: false, pending: 1 }
  await stages.tick(key)
  await become('review')
  expect(await stages.unmet(key)).toEqual({ step: 0, unmet: 0 })
  const seen = await review()
  expect(seen).toMatchObject({ partial: true, acceptance: { items: [{ state: 'met' }, { state: 'unsure' }] } })
  await stages.reviewLine(key, seen.digest, lineOf(seen, 0), 'seen')
  await become('release')
  expect(await stages.unmet(key)).toBeUndefined()
})

it('要他看的那条能直接去：文件由后台找，项目外的、链接、没了的都不给；合回了就不再指过去', async () => {
  const { home, dir, key, group, open, answer, question } = await project({ progress: {}, linked: true }), { stages, become, review } = await open()
  await mkdir(join(dir, '说明'))
  await writeFile(join(dir, '说明/怎么用.md'), '用法')
  group.things = [{ key: '那件', title: '改颜色' }]
  await answer([unmet({ look: { file: '说明/怎么用.md' } }), unsure({ look: { thing: 1 } })])
  await stages.tick(key)
  await become('review')
  expect(await question()).toContain('改颜色')
  const seen = await review(), [file, thing] = [lineOf(seen, 0), lineOf(seen, 1)]
  expect(seen.looks).toEqual({ [file]: { kind: 'file', name: '怎么用.md' }, [thing]: { kind: 'merge', key: '那件', title: '改颜色' } })
  expect(await stages.lookFile(key, file)).toBe(join(dir, '说明/怎么用.md'))
  expect([await stages.lookFile(key, thing), await stages.lookFile(key, '没有'), await stages.lookFile(key, undefined)]).toEqual([null, null, null])
  expect(await stages.reviewLine(key, seen.digest, thing, 'seen')).toEqual({ state: 'ok' })
  group.things = []
  expect(await review()).toMatchObject({ looks: { [file]: { kind: 'file', name: '怎么用.md' } }, took: { [thing]: 'seen' } })
  await rm(join(dir, '说明/怎么用.md'))
  expect(await stages.lookFile(key, file)).toBeNull()
  await writeFile(join(home, '外面.md'), '项目外')
  await symlink(join(home, '外面.md'), join(dir, '说明/怎么用.md'))
  expect(await stages.lookFile(key, file)).toBeNull()
  await answer([unmet({ look: { file: '../外面.md' } }), unsure({ look: { file: '.env' } })])
  await stages.recheck(key)
  // 重新核对过，之前逐条点的作废。
  await vi.waitFor(async () => { const { looks, took } = await review(); expect([looks, took]).toEqual([{}, {}]) }, 8000)
})

it('比计划晚几天只写出来，不改计划', async () => {
  const { key, open, state } = await project(), { stages, become } = await open()
  await stages.tick(key)
  expect((await become('review')).late).toBeUndefined()
  state.now += 3 * day
  expect((await stages.read(key))!.late).toBe(2)
})

it('没立过项的群没有阶段，什么都做不了', async () => {
  const { open } = await project(), { stages } = await open(), other = 'dir:/别的'
  expect([await stages.read(other), await stages.review(other), await stages.lookFile(other, 'x')]).toEqual([undefined, null, null])
  for (const answer of [stages.pass(other, 'x'), stages.close(other, 'x')]) expect(await answer).toEqual({ state: 'changed' })
  for (const answer of [stages.start(other), stages.recheck(other), stages.setStep(other, 0)]) expect(await answer).toMatchObject({ state: 'failed' })
  await stages.tick(other)
})

it('每种情况写哪一句，先后不能换', () => {
  const progress: StageProgress = { version: 1, passed: [], started: {} }, first = { id: 'a', state: 'done' as const, round: '1' }
  const record = { items: [], doer: [], original: {}, seen: {}, costs: [], checkedAt: 1, stamp: '甲' }
  const facts: StageFacts = { asks: 0, things: [], doer: [], first }, none = { asks: 0, things: [], doer: [] }
  const at = { progress, facts, record, stamp: '甲', final: false, due: false, broken: false, sending: false, checking: false, offline: false }
  const says = (more: Partial<Parameters<typeof stageState>[0]>) => stageState({ ...at, ...more }).state
  expect(says({})).toBe('review')
  expect(says({ final: true })).toBe('final')
  expect(says({ stamp: '乙' })).toBe('changed')
  expect(says({ stamp: undefined })).toBe('unchecked')
  expect(says({ record: { ...record, why: '没成' } })).toBe('unchecked')
  expect(says({ due: true, record: { ...record, why: '没成' } })).toBe('checking')
  expect(says({ facts: { ...facts, first: { ...first, state: 'waiting' } } })).toBe('asked')
  for (const state of ['blocked', 'stopped', 'idle', 'running'] as const) expect(says({ facts: { ...facts, first: { ...first, state } } })).toBe('halted')
  for (const busy of ['main', 'thing'] as const) expect(says({ facts: { ...facts, busy } })).toBe('doing')
  // 还没下达的阶段，别的事在干也不能写成正在做；正在送的算在做。
  expect(says({ facts: { ...none, busy: 'thing' } })).toBe('idle')
  expect(says({ facts: none, sending: true })).toBe('doing')
  expect(says({ progress: { ...progress, confirm: 'old' }, facts: { ...facts, busy: 'main' } })).toBe('confirm')
  expect(says({ progress: undefined })).toBe('confirm')
  expect(says({ progress: { ...progress, closedAt: 1 }, facts: { ...facts, busy: 'main' } })).toBe('closed')
})

it.each(['正在等用量', '正要去问用量'])('退出时%s，不等它读完，也不再开始核对', async when => {
  const { key, open, asked } = await project(), { stages, allow, changed } = await open(), slow = Promise.withResolvers<{ state: 'ok' }>()
  let stopped: Promise<void> | undefined
  const stop = () => { changed.mockClear(); stopped = stages.shutdown() }, mark = stages['mark'].bind(stages)
  if (when === '正要去问用量') stages['mark'] = async now => { await mark(now); stop() }
  allow.mockImplementationOnce(() => { if (when === '正在等用量') stop(); return slow.promise })
  await stages.tick(key)
  await stopped
  slow.resolve({ state: 'ok' })
  await new Promise(resolve => setTimeout(resolve, 50))
  expect([await asked(), stages.count, changed.mock.calls]).toEqual([[], 0, []])
})
