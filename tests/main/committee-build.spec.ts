import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { buildStep, type ProjectGroups } from '../../src/main/committee-build.ts'
import { commandKinds, parseCommands } from '../../src/main/project-commands.ts'
import { commandParts } from '../../src/main/observed-command.ts'
import { cutShort, mentions, pushes, stepParts } from '../../src/main/release-guard.ts'
import { riskKinds } from '../../src/shared/project.ts'
import type { BuildStep, Proposal } from '../../src/shared/committee.ts'

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, writeFile: vi.fn(fs.writeFile), readFile: vi.fn(fs.readFile) }
})

async function project() {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'project-')))
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await rm(home, { recursive: true, force: true })
  })
  const name = '资料册', dir = join(home, name), dot = join(dir, '.git'), marker = join(dot, 'monitor-case')
  const list = join(home, 'README.md'), id = '测试编号', config = join(home, '.gitconfig')
  vi.stubEnv('GIT_CONFIG_GLOBAL', config)
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  await writeFile(config, '[user]\nname = 测试\nemail = test@example.com\n')
  const proposal = { goal: '目标', milestones: [], bots: [], disputes: [], skip: [], deliver: [], done: [], risks: [], cost: 0, days: { smooth: 1, steady: 2 } } as unknown as Proposal
  const item = { id, approved: { at: 0, name, dir, step: 0 }, proposal, picks: {} }
  const run = (step: BuildStep, recover = false) => buildStep(step, home, {} as ProjectGroups, item, { recover })
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, env: { ...process.env, HOME: home }, encoding: 'utf8' }).trim()
  return { dir, home, dot, list, marker, id, run, git }
}

it('生成文件只在完整写好后才可见，写到一半中断不会留下半截文件', async () => {
  const { dir, dot, run } = await project()
  await run('folder')
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  let target = ''
  vi.mocked(writeFile).mockImplementationOnce(async path => {
    target = String(path)
    await fs.writeFile(path, '半截')
    throw new Error('写入中断')
  })
  await expect(run('rules')).rejects.toThrow('写入中断')
  expect(dirname(target)).toBe(dot)
  await expect(stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
  await run('rules')
  expect(await readFile(join(dir, '产品说明.md'), 'utf8')).toContain('做好以后每月费用：无')
})

it('AGENTS.md 里教的「项目命令.json」写法，监控台自己读得懂，几段和六样风险一样不少', async () => {
  const { dir, run } = await project()
  await run('folder')
  await run('rules')
  const rules = await readFile(join(dir, 'AGENTS.md'), 'utf8'), read = parseCommands(rules.split('```json\n')[1]!.split('```')[0]!)
  if (read.state !== 'ok') throw new Error(JSON.stringify(read))
  expect(Object.keys(read.commands)).toEqual(['version', ...commandKinds, 'risks', 'carry', 'tell'])
  expect(Object.keys(read.commands.risks!)).toEqual([...riskKinds])
  expect(rules).toContain('上线和退回由用户在监控台里点，不要自己执行')
  expect(rules).toContain('连着问好几遍，每一遍都要能单独跑通')
})

it.each(['空目录', '空仓库', '空标记'])('补写归属标记后可以继续，重新初始化有 HEAD 但缺少对象目录的仓库（%s）', async mode => {
  const { dir, dot, marker, id, run } = await project()
  await mkdir(dir)
  if (mode !== '空目录') await mkdir(dot)
  if (mode === '空标记') await writeFile(marker, '')
  await run('folder', true)
  expect(await readFile(marker, 'utf8')).toBe(id)
  await rm(join(dot, 'objects'), { recursive: true })
  await run('folder', true)
  expect((await stat(join(dot, 'objects'))).isDirectory()).toBe(true)
})

it('残留的主暂存区锁不影响首次提交，用户改过提交标题也不重复提交', async () => {
  const { dot, run, git } = await project()
  await run('folder')
  const lock = join(dot, 'index.lock')
  await writeFile(lock, '保留')
  await run('rules')
  expect(await readFile(lock, 'utf8')).toBe('保留')
  await rm(lock)
  expect(git('status', '--porcelain')).toBe('')
  git('commit', '--amend', '-m', '用户确认的标题')
  const head = git('rev-parse', 'HEAD')
  await run('rules')
  expect(git('rev-parse', 'HEAD')).toBe(head)
})

it('首次提交后补同步暂存区时，用户自己暂存过的内容原样留着', async () => {
  const { dir, run, git } = await project()
  await run('folder')
  await run('rules')
  const file = join(dir, 'AGENTS.md'), original = await readFile(file, 'utf8')
  await writeFile(file, '用户暂存的内容')
  git('add', 'AGENTS.md')
  await writeFile(file, original)
  git('rm', '-q', '--cached', 'CLAUDE.md')
  await run('rules')
  expect(git('show', ':AGENTS.md')).toBe('用户暂存的内容')
  expect(git('diff', '--cached', '--name-only')).toBe('AGENTS.md')
})

it('上级仓库不能接收子项目的首次提交', async () => {
  const { dot, home, git, run } = await project()
  await run('folder')
  git('-C', home, 'init', '-q')
  await rm(join(dot, 'HEAD'))
  await expect(run('rules')).rejects.toThrow()
  expect(git('-C', home, 'rev-list', '--all')).toBe('')
})

const header = '项目 | 说明\n--- | ---\n'
it.each(['符号链接', '目录', '读取失败', '无效编码'])('清单是%s时跳过并保留原件', async mode => {
  const { list, run } = await project()
  await run('folder')
  const bytes = Buffer.concat([Buffer.from(header), Buffer.from([255])])
  if (mode === '目录') await mkdir(list)
  if (mode === '符号链接') await symlink(list + '.原件', list)
  if (mode === '无效编码') await writeFile(list, bytes)
  if (mode === '读取失败') {
    await writeFile(list, header)
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    vi.mocked(readFile).mockImplementationOnce(fs.readFile).mockRejectedValueOnce(new Error('无法读取'))
  }
  await run('list')
  if (mode === '无效编码') expect(await readFile(list)).toEqual(bytes)
  if (mode === '读取失败') expect(await readFile(list, 'utf8')).toBe(header)
})

it('只在注释外登记项目，保留权限，并识别带反引号和斜线的已有项目', async () => {
  const { list, run } = await project()
  await run('folder')
  const text = '<!--\n' + header + '-->\n\n' + header
  await writeFile(list, text)
  await chmod(list, 0o666)
  await run('list')
  expect(await readFile(list, 'utf8')).toBe(text + '| 资料册 | 目标 |\n')
  expect((await stat(list)).mode & 0o777).toBe(0o666)
  const existing = header + '| \x60资料册/\x60 | 旧说明 |\n'
  await writeFile(list, existing)
  await run('list')
  expect(await readFile(list, 'utf8')).toBe(existing)
})

it('使用说明交代自动进入项目群的前提和入口，两份隐私说明交代批准后的保留期限', async () => {
  expect(await readFile('使用说明.md', 'utf8')).toMatch(/停留在.*自动进入.*历史立项.*任务做完时提醒.*系统通知/u)
  expect(await readFile('README.zh-CN.md', 'utf8')).toContain('已批准的立项记录会一直保留')
  expect(await readFile('README.md', 'utf8')).toMatch(/approved proposal records are retained indefinitely/iu)
})

it('AGENTS.md 里教的上线写法真的过得了上线前的检查，说不要写的真的会被拦下', async () => {
  const { dir, home, run } = await project()
  await run('folder')
  await run('rules')
  const lines = (await readFile(join(dir, 'AGENTS.md'), 'utf8')).split('\n')
  const codes = (about: string) => [...lines.find(line => line.includes(about))!.matchAll(/`([^`]+)`/gu)].map(match => match[1]!.replaceAll('分支名', 'main'))
  // 上线用的副本：停在用户同意的那一版。theirs 是远端已经有的分支。
  const judge = async (step: string, theirs = ['main']) => pushes(await stepParts(step, commandParts, async () => undefined), { branch: 'main', remotes: ['origin'], theirs, tags: [], inner: [] })
  const taught = codes('推代码来上线的')
  // 头一句是上线：推得上去，推不回旧的一版，靠第二句的强制。第三句是另用一个分支的，头一次推和以后都行。
  for (const theirs of [['main'], ['main', 'release']]) expect(await Promise.all(taught.map(step => judge(step, theirs)))).toEqual(['forward', undefined, undefined])
  expect(await Promise.all(codes('不要 `git pull`').map(step => judge(step)))).toEqual(['pulled', 'mirror', 'mirror'])
  for (const code of codes('项目文件夹的完整位置')) expect(mentions(code.replace('/…', dir.slice(home.length) + '/页面.html'), [dir], home), code).toBe(true)
  const [commit] = codes('版本编号')
  expect([cutShort(`git push origin ${commit}:refs/heads/main`), cutShort('git push origin $RELEASE_COMMIT:refs/heads/main')]).toEqual([false, true])
  expect(await Promise.all([...codes('子模块'), ...codes('curl')].map(step => judge(step)))).toEqual([undefined, undefined])
})
