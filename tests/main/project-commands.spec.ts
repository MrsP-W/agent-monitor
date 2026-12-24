import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { agreeSteps, commandFile, commandsView, parseCommands, readCommands, type ProjectCommands } from '../../src/main/project-commands.ts'

let root: string, dir: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'project-commands-')); dir = join(root, 'books'); await mkdir(dir) })
afterEach(() => rm(root, { recursive: true, force: true }))

const step = (run: string, say = '说明') => ({ run, say })
const full: ProjectCommands = {
  version: 1, check: step('npm test'), release: step('./up'), verify: step('./look'), rollback: { ...step('./back'), cannot: ['已经发出去的通知'] },
  risks: { downtime: '停一分钟' }, carry: ['.env'], tell: '页脚写着新日期',
}
const parse = (value: unknown) => parseCommands(JSON.stringify(value))
const why = (value: unknown) => { const read = parse(value); return read.state === 'broken' ? read.why : read.state }

it('写全了的、只写了一段的都能用', () => {
  expect(parse(full)).toEqual({ state: 'ok', commands: full })
  expect(parse({ version: 1, check: step('x'.repeat(500)) })).toMatchObject({ state: 'ok' })
  expect(parse({ version: 1, check: step('a'), tell: '字'.repeat(200), carry: Array.from({ length: 20 }, (_, n) => `a/${n}`) })).toMatchObject({ state: 'ok' })
})

it.each<[string, unknown, string]>([
  ['不是一份对象', [], '格式不对'],
  ['没写版本', { check: step('a') }, '版本'],
  ['版本比认识的新', { version: 2, check: step('a') }, '更新的版本'],
  ['多出来的字段', { version: 1, deploy: step('a') }, 'deploy'],
  ['段里多出来的字段', { version: 1, check: { ...step('a'), env: {} } }, 'env'],
  ['只有退回能写退不回来的', { version: 1, release: { ...step('a'), cannot: [] } }, 'cannot'],
  ['风险里多出来的', { version: 1, risks: { fun: '好玩' } }, 'fun'],
  ['原型上的名字也算多出来的', JSON.parse('{"version":1,"__proto__":{}}'), '__proto__'],
  ['步骤超过 500 字', { version: 1, verify: step('x'.repeat(501)) }, '500'],
  ['步骤写成两行', { version: 1, check: step('a\nb') }, '一行'],
  ['说明写成两行', { version: 1, check: step('a', 'b\u2028c') }, '一行'],
  ['夹着让字倒过来显示的字符', { version: 1, check: step('a \u202E b') }, '看不见'],
  ['步骤是空的', { version: 1, check: step(' ') }, '空'],
  ['缺说明', { version: 1, check: { run: 'a' } }, '说明'],
  ['退回没写退不回来的有哪些', { version: 1, rollback: step('a') }, 'cannot'],
  ['怎么认出新版超过 200 字', { version: 1, tell: '字'.repeat(201) }, '200'],
  ['怎么认出新版写成两行', { version: 1, tell: 'a\rb' }, '一行'],
  ['带的文件超过 20 个', { version: 1, carry: Array.from({ length: 21 }, (_, n) => `${n}`) }, '20'],
  ['带的文件写了完整路径', { version: 1, carry: ['/etc/hosts'] }, '/etc/hosts'],
  ['带的文件往上一层', { version: 1, carry: ['a/../../b'] }, 'a/../../b'],
])('%s：不用，并说明', (_name, value, reason) => {
  expect(why(value)).toContain(reason)
  expect(why(value)).toContain(commandFile)
})

it('步骤写错了、带的文件不对，说明里不只写上线：这里不知道项目填没填网址，要写就两个都写', async () => {
  const said = [{ release: { run: 'a' } }, { carry: 'a' }, { carry: ['/etc/hosts'] }, { carry: Array.from({ length: 21 }, (_, n) => `${n}`) }].map(value => why({ version: 1, ...value }))
  expect(said[0]).toContain('「上线或交付」那一段')
  await symlink(join(root, 'gone'), join(dir, 'broken'))
  await mkdir(join(dir, 'folder'))
  for (const name of ['broken', 'folder']) {
    await writeFile(join(dir, commandFile), JSON.stringify({ version: 1, carry: [name] }))
    const read = await readCommands(dir)
    said.push(read.state === 'broken' ? read.why : read.state)
  }
  for (const text of said) {
    expect(text).toContain('现在不能用：')
    expect(text.includes('上线'), text).toBe(text.includes('交付'))
  }
})

it('内容不成样子的说读不懂', () => { expect(parseCommands('{')).toEqual({ state: 'broken', why: expect.stringContaining('格式不对') }) })

it('没有这份文件和文件读不了分得开', async () => {
  expect(await readCommands(dir)).toEqual({ state: 'missing' })
  await mkdir(join(dir, commandFile))
  expect(await readCommands(dir)).toMatchObject({ state: 'broken' })
})

it('带的文件：指到项目外的链接、断掉的链接、文件夹都不行；指在项目里的和还没有的可以', async () => {
  await writeFile(join(root, 'secret'), 'x')
  await writeFile(join(dir, 'real'), 'x')
  await mkdir(join(dir, 'folder'))
  await symlink(join(root, 'secret'), join(dir, 'out'))
  await symlink(root, join(dir, 'up'))
  await symlink(join(root, 'gone'), join(dir, 'broken'))
  await symlink('real', join(dir, 'in'))
  // 从链接进来的项目，自己的文件不能当成在外面。
  await symlink(dir, join(root, 'alias'))
  const read = async (name: string, from = dir) => {
    await writeFile(join(dir, commandFile), JSON.stringify({ version: 1, carry: [name] }))
    const result = await readCommands(from)
    return result.state === 'broken' ? result.why : result.state
  }
  for (const name of ['out', 'up/secret', 'up/none', 'broken', 'folder', '.']) expect(await read(name), name).toContain(`「${name}」`)
  for (const name of ['real', './real', 'in', 'later/.env']) expect(await read(name), name).toBe('ok')
  expect(await read('real', join(root, 'alias'))).toBe('ok')
})

it('一段一段比：没同意过的、和上次一样的、和上次不一样的分得开', () => {
  const agreed = agreeSteps(full, ['check', 'release', 'verify'], 5)
  expect(agreed).toEqual({ check: { ...step('npm test'), at: 5, digest: expect.any(String) }, release: expect.anything(), verify: expect.anything() })
  const next = { ...full, release: step('./up --now'), verify: step('./look', '换了说明') }
  expect(commandsView(next, agreed).items).toEqual([
    { kind: 'check', ...step('npm test'), agreed: true },
    { kind: 'release', ...step('./up --now'), agreed: false, was: './up' },
    // 命令没变、只换了说明的，把上次的说明一起给他看，不然两份原文一样，看不出差别。
    { kind: 'verify', ...step('./look', '换了说明'), agreed: false, was: '说明\n./look' },
    { kind: 'rollback', ...step('./back'), agreed: false },
  ])
})

it('同意只算当时看到的那一份：内容变了、已经同意过，整份的摘要都会变', () => {
  const seen = commandsView(full).digest
  expect(commandsView(structuredClone(full)).digest).toBe(seen)
  expect(commandsView({ ...full, check: step('true') }).digest).not.toBe(seen)
  expect(commandsView(full, agreeSteps(full, ['check'], 5)).digest).not.toBe(seen)
})

it('项目里没有的那一段没法同意；这一段的同意挪到别段不算', () => {
  expect(agreeSteps({ version: 1, check: step('a') }, ['release', 'check'], 5)).toEqual({ check: expect.anything() })
  const same = { version: 1 as const, check: step('a'), release: step('a') }
  expect(commandsView(same, { release: agreeSteps(same, ['check'], 5).check! }).items.map(item => item.agreed)).toEqual([false, false])
})
