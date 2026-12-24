import { execFileSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
const put = async (dir: string, name: string, text = name) => {
  await mkdir(dirname(join(dir, name)), { recursive: true })
  await writeFile(join(dir, name), text)
}
const save = (dir: string) => { git(dir, 'add', '-A'); git(dir, 'commit', '-qm', '修改') }
const signed = (dir: string) => { git(dir, 'config', 'user.name', '测试'); git(dir, 'config', 'user.email', 'test@example.com') }
async function repo(dir: string, name: string) {
  const at = join(dir, name)
  await mkdir(at, { recursive: true })
  git(at, 'init', '-q', '-b', 'main')
  signed(at)
  await put(at, '页面.js', '原来的')
  save(at)
  return at
}
const exclude = (dir: string, rules: string) => writeFile(join(dir, '.git/info/exclude'), rules)
async function module(dir: string, home: string, deep = false) {
  const source = await repo(home, '来源')
  await put(source, '.gitignore', 'node_modules/\n')
  save(source)
  if (deep) {
    git(source, 'submodule', 'add', '-q', await repo(home, '里层来源'), '里层')
    save(source)
  }
  git(dir, 'submodule', 'add', '-q', source, '模块')
  save(dir)
}
const checkout = (copy: string) => { git(copy, 'submodule', 'update', '-q', '--init', '--recursive') }

export interface Lost {
  /** 开工前项目里的样子。 */
  before: (dir: string, home: string) => Promise<unknown>
  /** 助手在副本里做的。 */
  work: (copy: string) => Promise<unknown>
  /** 要让使用者看到的名字。 */
  listed: string
}

/** 副本删掉就没了、改动清单里又看不到的内容。合回、「不要了」、自动开工收上一件和重启收尾用同一批例子。 */
export const lostRepos: [string, Lost][] = [
  // 依赖整份复制用的是 macOS 的写时复制参数，云端的 Linux 上副本里没有依赖。
  ...(process.platform !== 'darwin' ? [] : [
    ['改了又提交', async (at: string) => { await put(at, '页面.js', '新写的'); save(at) }],
    ['改了没提交', (at: string) => put(at, '页面.js', '新写的')],
    ['改了用 stash 存着', async (at: string) => { await put(at, '页面.js', '新写的'); git(at, 'stash', '-q') }],
    ['改了又让 Git 别看', async (at: string) => { git(at, 'update-index', '--skip-worktree', '页面.js'); await put(at, '页面.js', '新写的') }],
    ['在 coverage 文件夹里写了源码', (at: string) => put(at, 'coverage/保费.js')],
  ] as const).map(([name, change]): [string, Lost] => ['依赖目录里项目原有的仓库，' + name, {
    before: async dir => { await exclude(dir, 'node_modules/\n'); await repo(dir, 'node_modules/自家库') },
    work: copy => change(join(copy, 'node_modules/自家库')),
    listed: 'node_modules/自家库/',
  }]),
  ['子模块的依赖目录里新建的仓库', {
    before: module, work: copy => { checkout(copy); return repo(join(copy, '模块'), 'node_modules/小程序') }, listed: '模块/node_modules/小程序/',
  }],
  ['子模块里用 stash 存着的改动', {
    before: module, listed: '模块/',
    work: async copy => { checkout(copy); const at = join(copy, '模块'); signed(at); await put(at, '页面.js', '新写的'); git(at, 'stash', '-q') },
  }],
  ['写在没取出来的子模块文件夹里的文件', { before: module, listed: '模块/', work: copy => put(copy, '模块/新功能.js') }],
  ['写在没取出来的里层子模块文件夹里的文件', {
    before: (dir, home) => module(dir, home, true), listed: '模块/里层/',
    work: copy => { git(copy, 'submodule', 'update', '-q', '--init'); return put(copy, '模块/里层/新功能.js') },
  }],
  ['子模块里让 Git 别看的改动', {
    before: module, listed: '模块/',
    work: copy => { checkout(copy); git(join(copy, '模块'), 'update-index', '--assume-unchanged', '页面.js'); return put(copy, '模块/页面.js', '新写的') },
  }],
  ['子模块里归 Git 管的 coverage 源码、项目又设了不看子模块的改动', {
    listed: '模块/',
    before: async (dir, home) => {
      const source = await repo(home, '来源')
      await put(source, 'src/coverage/保费.js', '原来的')
      await put(source, 'src/coverage/lcov.info')
      save(source)
      git(dir, 'submodule', 'add', '-q', source, '模块')
      git(dir, 'config', '-f', '.gitmodules', 'submodule.模块.ignore', 'dirty')
      save(dir)
    },
    work: copy => { checkout(copy); return put(copy, '模块/src/coverage/保费.js', '新写的') },
  }],
  ['里层子模块只在本地分支上的提交', {
    before: (dir, home) => module(dir, home, true), listed: '模块/里层/',
    work: async copy => {
      checkout(copy)
      const at = join(copy, '模块/里层')
      signed(at)
      git(at, 'switch', '-qc', '本地')
      await put(at, '页面.js', '新写的')
      save(at)
      git(at, 'switch', '-q', '--detach', 'origin/main')
    },
  }],
]

/** 助手在开工时的分支上提交了报告，又从头另开一条分支接着干：那次提交只剩开工时的分支留着。 */
export const strayBranch: Lost = {
  before: async () => {},
  work: async copy => {
    const base = git(copy, 'rev-parse', 'HEAD')
    await put(copy, '报告.md')
    save(copy)
    git(copy, 'switch', '-qc', '另一做法', base)
  },
  listed: '报告.md',
}

const page = (title: string) => `
<!doctype html>
<html lang="en">

<head>
    <title>Code coverage report for ${title}</title>
    <meta charset="utf-8" />
</head>
</html>
`
const site = ['base.css', 'block-navigation.js', 'favicon.png', 'prettify.css', 'prettify.js', 'sort-arrow-sprite.png', 'sorter.js']
const pages = [['index.html', 'All files'], ['src/index.html', 'src'], ['src/a.js.html', 'src/a.js'], ['src/lib/index.html', 'src/lib'], ['src/lib/b.js.html', 'src/lib/b.js']] as const
/** 各家工具跑完留在 coverage 里的，文件名和网页开头照真跑出来的抄。 */
export const reports: [string, (at: string) => Promise<unknown>][] = ([
  ['vitest', ['clover.xml', 'coverage-final.json', '.tmp/coverage-0.json', ...site], pages],
  ['jest', ['clover.xml', 'coverage-final.json', 'lcov.info', ...site.map(name => 'lcov-report/' + name)], pages.map(([name, title]) => ['lcov-report/' + name, title])],
  ['nyc', ['lcov.info', 'coverage-summary.json', 'cobertura-coverage.xml', ...site], pages],
  ['c8', ['lcov.info', 'tmp/coverage-4321-1766000000000-0.json', ...site], pages],
] as [string, string[], (readonly [string, string])[]][]).map(([tool, files, pages]) => [tool, async at => {
  for (const name of files) await put(at, name)
  for (const [name, title] of pages) await put(at, name, page(title))
}])
const vitest = reports[0]![1]

/** 文件夹的名字像工具生成的，里面是手写的；后面几个和真的覆盖率报告放在一起。 */
export const handWritten: [string, Lost][] = [
  ...['src/coverage/保费计算.js', 'coverage/保险范围.md', '资料/Pods/名单.md'].map(path => [path, (copy: string) => put(copy, path)] as const),
  ...['coverage/保障范围.md', 'coverage/src/保费.js', 'coverage/对外说明.html', 'coverage/费率.v2.html', 'coverage/coverage-2026.json', 'coverage/资料/coverage-1.json'].map(path => [path, async (copy: string) => { await vitest(join(copy, 'coverage')); await put(copy, path) }] as const),
].map(([path, work]) => [path, { before: dir => exclude(dir, 'coverage/\nPods/\n'), work, listed: path }])

/** 子模块里跑过测试，只多了一份覆盖率报告；written 是再放一个手写的。 */
export const testedModule = (written?: string): Lost => ({
  before: async (dir, home) => {
    const source = await repo(home, '来源')
    await put(source, '.gitignore', 'coverage/\n')
    save(source)
    git(dir, 'submodule', 'add', '-q', source, '模块')
    save(dir)
  },
  work: async copy => { checkout(copy); await vitest(join(copy, '模块/coverage')); if (written) await put(copy, written) },
  listed: '模块/',
})
lostRepos.push(['子模块的覆盖率报告旁边手写的文件', testedModule('模块/coverage/保障范围.md')])

/** 虚拟环境和手写的脚本放在同一层。 */
export const besideVenv: Lost = {
  before: dir => exclude(dir, '工具/\n'),
  work: async copy => { for (const name of ['pyvenv.cfg', 'bin/python', 'lib/包.py', '分析.py']) await put(copy, '工具/' + name) },
  listed: '工具/分析.py',
}
/** 带缓存标记的文件夹里有手写的脚本，分不清哪些是缓存。 */
export const besideCache: Lost = {
  before: dir => exclude(dir, '工具/\n'),
  work: async copy => { for (const name of ['CACHEDIR.TAG', '分析.py']) await put(copy, '工具/' + name) },
  listed: '工具/',
}
