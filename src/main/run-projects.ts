import type { Stats } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import type { DispatchRun, GroupInfo } from '../shared/dispatch.ts'

export type ProjectGroup = Pick<GroupInfo, 'key' | 'name' | 'dir' | 'sessions' | 'thing'> & { registered: string[] }

const below = (dir: string, root: string) => dir.startsWith(root.endsWith(sep) ? root : root + sep)
const version = (info: Stats) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`
const longest = (dir: string, dirs: Map<string, string | null>) =>
  [...dirs.keys()].filter(path => path === dir || below(dir, path)).sort((a, b) => b.length - a.length)[0]

/** 同一目录或仓库被多个群登记时，不能按左栏顺序随便挑一个。 */
function register(owners: Map<string, string | null>, path: string, key: string | null) {
  owners.set(path, owners.has(path) && owners.get(path) !== key ? null : key)
}

/** 只读 Git 的目录指针。群内派活始终跟着派它的会话，群外派活才按工作目录找群。 */
export class RunProjects {
  private readonly repositories = new Map<string, { stamp: string; git?: string; commonStamp?: string; root: string }>()

  /** 主仓库看 .git 目录，工作树看两个指针文件。指针没变就沿用解析好的公共目录。 */
  private async repository(dir: string) {
    const dot = join(dir, '.git')
    const info = await lstat(dot).catch(() => undefined)
    if (!info) { this.repositories.delete(dir); return }
    const stamp = version(info), previous = this.repositories.get(dir)
    const cached = previous?.stamp === stamp ? previous : undefined
    if (info.isDirectory()) {
      if (cached) return cached.root
      const root = await realpath(dot).catch(() => dot)
      this.repositories.set(dir, { stamp, root })
      return root
    }
    if (!info.isFile()) return
    let git = cached?.git
    if (!git) {
      const pointer = await readFile(dot, 'utf8').catch(() => '')
      const target = /^gitdir:\s*(.+)$/u.exec(pointer.trim())?.[1]
      if (!target) return
      git = resolve(dir, target)
    }
    const path = join(git, 'commondir')
    const file = await lstat(path).catch(() => undefined)
    const commonStamp = file?.isFile() ? version(file) : ''
    if (cached?.commonStamp === commonStamp) return cached.root
    const common = commonStamp && (await readFile(path, 'utf8').catch(() => '')).trim()
    const target = common ? resolve(git, common) : basename(dirname(git)) === 'worktrees' ? dirname(dirname(git)) : git
    const root = await realpath(target).catch(() => target)
    this.repositories.set(dir, { stamp, root, git, commonStamp })
    return root
  }

  async assign<T extends Pick<DispatchRun, 'session' | 'dir'>>(groups: readonly ProjectGroup[], runs: readonly T[]) {
    const sessions = new Map<string, string>()
    const roots = new Map<string, string | null>(), extra = new Map<string, string | null>()
    for (const group of groups) {
      for (const session of group.sessions ?? []) sessions.set(session, group.key)
      // 另开的事只认自己的会话。副本和项目是同一个仓库，登记了会让群外的活分不清归谁。
      if (group.thing) continue
      register(roots, resolve(group.dir), group.key)
      for (const dir of group.registered) register(extra, resolve(dir), group.key)
    }
    // 同一轮里几个工作树可能都在同一层，不重复往上查。
    const repos = new Map<string, string | undefined>()
    const repo = async (dir: string): Promise<string | undefined> => {
      if (!repos.has(dir)) {
        const parent = dirname(dir)
        repos.set(dir, await this.repository(dir) ?? (parent === dir ? undefined : await repo(parent)))
      }
      return repos.get(dir)
    }
    const owners = async (dirs: Map<string, string | null>) => {
      const byRepo = new Map<string, string | null>()
      for (const [dir, key] of dirs) {
        const root = await repo(dir)
        if (root) register(byRepo, root, key)
      }
      return byRepo
    }
    let primaryRepos: Map<string, string | null> | undefined, extraRepos: Map<string, string | null> | undefined
    const locate = async (dir: string) => {
      const primary = longest(dir, roots)
      // 有的群就是所有项目的上级目录。外置工作树也放在它下面，先核对更具体的仓库和登记目录。
      if (primary && (dir === primary || ![...roots.keys()].some(path => below(path, primary)))) return roots.get(primary)
      const root = await repo(dir)
      if (root) {
        primaryRepos ??= await owners(roots)
        if (primaryRepos.has(root)) return primaryRepos.get(root)
        extraRepos ??= await owners(extra)
        if (extraRepos.has(root)) return extraRepos.get(root)
      }
      const registered = longest(dir, extra)
      if (registered && (!primary || registered.length > primary.length)) return extra.get(registered)
      // 已删除的「项目-wt/工作树名」只认同一路径下完整匹配的项目，不凭简称或标题猜。
      const tree = /^(.*)-wt\/.+$/u.exec(dir)?.[1]
      if (!root && tree && (roots.has(tree) || extra.has(tree)) && await lstat(dir).then(() => false, error => error.code === 'ENOENT')) {
        return roots.has(tree) ? roots.get(tree) : extra.get(tree)
      }
      return primary ? roots.get(primary) : undefined
    }
    const byDir = new Map<string, string | null | undefined>()
    const result = new Map<string, T[]>()
    for (const run of runs) {
      let key = sessions.get(run.session)
      if (!key && isAbsolute(run.dir)) {
        const dir = resolve(run.dir)
        if (!byDir.has(dir)) byDir.set(dir, await locate(dir))
        key = byDir.get(dir) ?? undefined
      }
      if (!key) continue
      const assigned = result.get(key) ?? []
      assigned.push(run)
      result.set(key, assigned)
    }
    return result
  }
}
