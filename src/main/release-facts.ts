import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ReleaseFacts } from '../shared/project.ts'
import type { Tree } from './changes.ts'
import { dryRun, operands } from './release-guard.ts'

/**
 * 步骤跑完以后看事实：代码到底推上去没有，推上去的是不是他点头的那一版。
 * 靠读步骤的文字永远认不全。副本里的远端记录在推成功、或者没有变化时，都是远端此刻真实的值；
 * git 自己留的记录（GIT_TRACE2_EVENT）写着脚本、node、make 里真的跑过哪些推送，参数是展开以后的。
 */

type Git = Tree['git']
/** 远端分支的记录，各指到哪一笔。 */
export type Refs = ReadonlyMap<string, string>
export interface Step {
  /** 在副本里跑的 git。 */
  git: Git
  copy: string
  /** 项目文件夹那份的 git。 */
  project: Git
  /** 项目命令.json 在一笔提交里的位置：里面有它的是整份项目，没有的是只放成品的分支。 */
  mark: string
  /** 放 git 记录的文件夹。 */
  trace: string
  /** 点头的那一版；退回时是要退到的那一版。 */
  sha: string
  /** 退回时要退掉的那一版，和它当初推到了哪几条分支、各是哪一笔；旧的记录没有后一样。 */
  from?: { sha: string; pushed: Readonly<Record<string, string>> | undefined }
  /** 点头这一版以前上成时推到的分支。 */
  known: readonly Readonly<Record<string, string>>[]
  /** 副本建好时停在哪个分支。 */
  branch: string | undefined
  /** 照文字认出来的推给谁，见 pushes()。git 没留下记录时才用。 */
  sends: readonly string[]
  /** 副本建好时的记录。 */
  before: Refs
}
interface Traced { name: string; args: string[]; tree: string; ok: boolean }
/** git 留下的记录，一个程序一个文件，写到一半的也认。一份都没有的是空的。 */
async function traced(folder: string): Promise<Traced[]> {
  const found: Traced[] = []
  for (const file of (await readdir(folder).catch(() => [])).sort()) {
    const text = await readFile(join(folder, file), 'utf8').catch(() => '')
    const events = text.split('\n').flatMap(row => { try { return [JSON.parse(row) as Record<string, unknown>] } catch { return [] } })
    const of = (event: string) => events.find(one => one.event === event), argv = of('start')?.argv as string[] | undefined, name = of('cmd_name')?.name
    if (!argv || typeof name !== 'string') continue
    let at = 1
    while (argv[at]?.startsWith('-')) at += /^(?:-[Cc]|--(?:git-dir|work-tree|namespace|config-env))$/u.test(argv[at]!) ? 2 : 1
    found.push({ name, args: argv.slice(at + 1), tree: String(of('def_repo')?.worktree ?? ''), ok: of('exit')?.code === 0 })
  }
  return found
}

/** 只挑在 git 这份仓库里跑的：它自己，和它用 git worktree add 出来的，中途又删掉的也算。子模块、另外下载或新建的仓库不算。 */
async function own(git: Git, all: readonly Traced[]) {
  const plain = (path: string) => path.normalize('NFC')
  const trees = new Set([...(await git(['worktree', 'list', '--porcelain']).catch(() => '')).split('\n').flatMap(row => row.startsWith('worktree ') ? [row.slice(9)] : [])].map(plain))
  const ends = all.flatMap(({ name, args, tree, ok }) => {
    const path = name === 'worktree' && ok && args[0] === 'add' && trees.has(plain(tree)) ? operands(args.slice(1), /^(?:-[bB]|--reason)$/u)[0] : undefined
    // 记录里没有当时在哪个文件夹，相对位置只能比后半截。
    const end = path?.replace(/^(?:\.{0,2}\/)+/u, '').replace(/\/+$/u, '')
    return end ? ['/' + plain(end)] : []
  })
  return all.filter(({ tree }) => tree && (trees.has(plain(tree)) || ends.some(end => plain(tree).endsWith(end))))
}

/** 真的在推内容的：试推、只删远端分支的不算。 */
const sending = ({ name, args }: Traced) => name === 'push' && !args.some(arg => arg === '-n' || dryRun.test(arg) || arg === '-d' || arg === '--delete')

interface Aim { ref: string; /** 推的不是副本里的分支，是远端的记录或别的一笔，比如先把线上现在那份另存一个名字。 */ other: boolean }
interface Push { /** 写明了推到哪几条的。 */ aims: Aim[]; /** 没写推哪个、或者写 HEAD 的：推的是当时所在的分支。 */ loose: boolean; /** 推标签、直接写地址、没有远端记录的：核对不了。 */ blind: boolean; remote: string; tree: string; ok: boolean }

/** 没写推给谁的，照 git 自己的先后找。 */
export async function usualRemote(git: Git, branch: string | undefined) {
  const read = (...args: string[]) => git(args).then(out => out.trimEnd(), () => '')
  for (const key of [...(branch ? [`branch.${branch}.pushRemote`] : []), 'remote.pushDefault', ...(branch ? [`branch.${branch}.remote`] : [])]) { const name = await read('config', '--get', key); if (name) return name }
  const all = (await read('remote')).split('\n').filter(Boolean)
  return all.length === 1 ? all[0]! : 'origin'
}

const zero = /^0+$/u
const mostFiles = 5

export async function outcome(step: Step): Promise<ReleaseFacts> {
  const { git, copy, project, mark, sha, from, known, branch, sends, before } = step, returning = from !== undefined
  const text = (...args: string[]) => git(args).then(out => out.trimEnd(), () => '')
  const rows = async (...args: string[]) => (await text(...args)).split('\n').filter(Boolean)
  // 步骤把版本记录整个换掉的（删了重新建、再直接推到一个地址），副本已经不是原来那份，没有东西可对。
  if (!await text('rev-parse', '--verify', '-q', sha + '^{commit}')) return {}
  const after = new Map((await rows('for-each-ref', '--format=%(objectname) %(refname) %(symref)', 'refs/remotes')).flatMap(row => { const [id = '', ref, to] = row.split(' '); return ref && !to ? [[ref, id] as const] : [] }))
  const names = async (where: string) => new Set(await rows('for-each-ref', '--format=%(refname:lstrip=2)', where))
  const [heads, tags, remotes] = await Promise.all([names('refs/heads'), names('refs/tags'), rows('remote').then(list => new Set(list))])
  const fetches = (await text('config', '-z', '--get-regexp', '^remote\\..*\\.fetch$')).split('\0').flatMap(row => { const [, remote, src, dst] = /^remote\.([\s\S]+)\.fetch\n\+?([^:^]+):(.+)$/u.exec(row) ?? []; return remote && src && dst ? [{ remote, src, dst }] : [] })
  /** 推到远端的这个分支，副本里记在哪一条上。没有记的为空。 */
  const track = (remote: string, name: string) => {
    for (const one of fetches) if (one.remote === remote) {
      const full = 'refs/heads/' + name, [head = '', tail] = one.src.split('*')
      if (tail === undefined ? one.src === full : full.length >= head.length + tail.length && full.startsWith(head) && full.endsWith(tail)) return tail === undefined ? one.dst : one.dst.replace('*', () => full.slice(head.length, full.length - tail.length))
    }
  }

  /** 这次真的推动了的，和推成了哪一笔。取远端时更新的不算：那是别人推的。 */
  const moved = new Map<string, string>(), theirs = new Set([...before].flatMap(([ref, id]) => ref.startsWith('refs/remotes/') ? [id] : []))
  const logs = join(copy, '.git/logs/refs/remotes')
  for (const entry of await readdir(logs, { recursive: true, withFileTypes: true }).catch(() => [])) if (entry.isFile()) {
    const path = join(entry.parentPath, entry.name), ref = 'refs/remotes' + path.slice(logs.length)
    for (const row of (await readFile(path, 'utf8')).split('\n')) {
      const [, id, how] = /^\S+ (\S+) [^\t]*\t?(.*)$/u.exec(row) ?? []
      if (!id || zero.test(id)) continue
      if (how === 'update by push') moved.set(ref, id)
      else theirs.add(id)
    }
  }

  const all = await traced(step.trace), pushes: Push[] = []
  const mine = await own(git, all)
  for (const { args, tree, ok } of mine.filter(sending)) {
    const [to, ...specs] = operands(args, /^(?:-o|--(?:push-option|receive-pack|exec|repo))$/u), remote = to ?? await usualRemote(git, branch)
    const push: Push = { aims: [], loose: false, blind: !remotes.has(remote), remote, tree, ok }
    if (!specs.length) { if (args.includes('--tags') && !args.some(arg => /^--(?:all|branches|mirror)$/u.test(arg))) push.blind = true; else push.loose = true }
    for (const [n, raw] of specs.entries()) {
      const spec = raw.replace(/^\+/u, ''), cut = spec.lastIndexOf(':'), src = cut < 0 ? spec : spec.slice(0, cut), dst = cut < 0 ? spec : spec.slice(cut + 1), short = dst.replace(/^(?:refs\/)?heads\//u, ''), tag = tags.has(src) && !heads.has(src)
      if (cut >= 0 && !src && dst) continue
      if (!dst || dst.includes('*') || (cut < 0 && /^(?:HEAD|@)$/u.test(dst))) { push.loose = true; continue }
      const ref = raw === 'tag' || specs[n - 1] === 'tag' || short.startsWith('refs/') ? undefined : track(remote, short)
      if (ref === undefined || (tag && !dst.startsWith('refs/') && !after.has(ref))) push.blind = true
      else push.aims.push({ ref, other: tag || /^(?:refs\/)?remotes\//u.test(src) || [...remotes].some(one => src.startsWith(one + '/')) || (/^[0-9a-f]{7,64}$/u.test(src) && !sha.startsWith(src)) })
    }
    if (push.aims.length || push.loose || push.blind) pushes.push(push)
  }
  /** 照文字看是在往看得见的远端推。 */
  const said = sends.some(name => name === '*' || name === '' || remotes.has(name))
  // git 太旧没留下记录：照文字当成推过当时所在的分支。只在别的语言里提到推送的，上线时不算，也可能根本没走到那里。
  if (!all.length && !moved.size && (returning ? said : sends.some(name => name === '' || remotes.has(name)))) pushes.push({ aims: [], loose: true, blind: false, remote: '*', tree: copy, ok: true })

  const tree = (id: string) => text('rev-parse', '--verify', '-q', id + '^{tree}'), target = await tree(sha)
  const inside = (old: string, id: string) => git(['merge-base', '--is-ancestor', old, id]).then(() => true, () => false)
  let past: Promise<Set<string>> | undefined
  /** 内容是不是项目更早的某一版。和项目没有共同来历的，是单独放成品的分支。 */
  const older = async (id: string) => await text('merge-base', sha, id) !== '' && (await (past ??= git(['log', '--format=%T', sha], { slow: true, limit: 256 * 1024 * 1024 }).then(out => new Set(out.split('\n'))))).has(await tree(id))
  const holds = async (id: string) => await git(['ls-tree', '-z', '--name-only', id, '--', mark]) !== ''
  /** 点头那一版自己就没有项目命令.json 的，靠它分不出是不是成品分支，只能看来历。 */
  const whole = await holds(sha)
  /** same 和点头的一样；added 只多了这次新做的；mixed 夹着别的改动；older 就是项目更早的那一笔；apart 只放成品。 */
  const kindOf = async (id: string): Promise<'same' | 'added' | 'mixed' | 'older' | 'apart'> => {
    if (await tree(id) === target) return 'same'
    const has = await inside(sha, id), late = !has && from !== undefined && await inside(from.sha, id)
    if (!has && !late && await inside(id, sha)) return 'older'
    if (whole && !await holds(id)) return 'apart'
    if (late) return 'mixed'
    if (!has && !whole) return 'apart'
    // 整份项目，点头那一笔却不在来历里（变基、压成一笔、换过去再提交）：旧文件有一个不一样，就不是他点头的那一版。
    if (!has && await git(['diff', '--no-ext-diff', '--ignore-submodules=none', '--no-renames', '--name-only', '--diff-filter=a', '-z', sha, id])) return 'mixed'
    const count = async (not: Iterable<string>) => Number(await git(['rev-list', '--count', '--ignore-missing', '--stdin'], { input: [id, '^' + sha, ...[...not].map(one => '^' + one)].join('\n') + '\n', slow: true }))
    return await count([]) === await count(theirs) ? 'added' : 'mixed'
  }
  /** 没推动的这一条现在对不对。right 内容一样，或者这一版以前上成时推的就是这一笔；apart 只放成品，这次的成品没有变化；退回时没有变就是不对。 */
  const still = async (ref: string, id: string): Promise<'right' | 'apart' | 'mixed' | 'stale'> => {
    if (known.some(map => map[ref] === id) || await tree(id) === target) return 'right'
    if (returning) return 'stale'
    const product = whole && !await holds(id)
    if (!product && await inside(sha, id)) return 'mixed'
    return (whole && !product) || await older(id) ? 'stale' : 'apart'
  }

  const pushed: Record<string, string> = {}, stale = new Set<string>(), mixed = new Map<string, string>(), lent = new Map<string, string>(), maybe: string[] = []
  const claimed = new Set(pushes.flatMap(push => push.aims.map(one => one.ref)))
  let good = false, unknown = false
  for (const [ref, id] of moved) {
    const kind = await kindOf(id)
    // 把远端本来就有的一笔、更早的一版推成另一个名字，说明不了这一版上去没有。
    if (kind === 'older' || (kind !== 'same' && theirs.has(id) && !known.some(map => map[ref] === id))) { lent.set(ref, id); continue }
    pushed[ref] = id
    if (kind === 'mixed') mixed.set(ref, id)
    else good = true
  }
  const settle = (ref: string, id: string) => { good = true; pushed[ref] ??= id }
  for (const { aims, loose, remote, tree: at, ok } of pushes) {
    for (const { ref, other } of aims) if (!moved.has(ref)) {
      const id = after.get(ref), now = id !== undefined && pushes.some(push => push.ok && push.aims.some(one => one.ref === ref)) ? await still(ref, id) : 'stale'
      if (now === 'right' || now === 'apart') settle(ref, id!)
      else if (other) unknown = true
      else if (now === 'mixed') mixed.set(ref, id!)
      else stale.add(ref)
    }
    if (!loose || [...moved.keys()].some(ref => !claimed.has(ref))) continue
    if (!ok) { unknown = true; continue }
    // 当时停在哪个分支没有记录，步骤里到过的都看。
    const been = await visited(step, at), seen = new Map(been.flatMap(name => (remote === '*' ? [...remotes] : [remote]).flatMap(one => { const ref = track(one, name), id = ref && after.get(ref); return ref && id ? [[ref, id] as const] : [] })))
    const fine: [string, string][] = [], wrong: string[] = []
    let sure = false
    for (const [ref, id] of seen) {
      const now = await still(ref, id)
      if (now === 'mixed') mixed.set(ref, id)
      else if (now === 'stale') wrong.push(ref)
      else fine.push([ref, id])
      sure ||= now === 'apart' || known.some(map => map[ref] === id)
    }
    if (wrong.length && !sure) maybe.push(...wrong)
    else if (fine.length) for (const [ref, id] of fine) settle(ref, id)
    else unknown = true
  }
  const blind = pushes.some(push => push.blind)
  let none = false
  if (!good && !stale.size && !maybe.length && !mixed.size && !blind && (unknown || lent.size)) {
    if (lent.size) for (const [ref, id] of lent) { if (await kindOf(id) === 'mixed') mixed.set(ref, id); else stale.add(ref) }
    // 看不出推到哪一条的：有一条内容就是这一版，算本来就在上面。
    else none = !(await rows('for-each-ref', '--format=%(tree)', 'refs/remotes')).includes(target)
  }
  // 要退掉的那一版当初推到的分支，一条都没有变。只退了其中几条的不算：有人把开发分支和正式分支分开推。
  if (from?.pushed && (pushes.length ? pushes.some(push => push.aims.length || push.loose) : said)) {
    const old: [string, string][] = []
    for (const [ref, id] of Object.entries(from.pushed)) if (await still(ref, id) !== 'right') old.push([ref, id])
    if (old.length && old.every(([ref, id]) => (moved.get(ref) ?? after.get(ref)) === id)) for (const [ref] of old) stale.add(ref)
  }

  // 只知道推的是到过的哪几个分支里的一个，别处已经写得出是哪条的就不用它。
  if (!stale.size) for (const ref of maybe) stale.add(ref)

  const short = (ref: string) => remotes.size > 1 ? ref.slice(13) : ref.slice(13).replace(/^[^/]*\//u, '')
  const more = async (id: string) => (await git(['diff', '--no-ext-diff', '--ignore-submodules=none', '--no-renames', '--name-only', '-z', sha, id])).split('\0').filter(Boolean)
  const told = (files: string[]) => ({ files: files.slice(0, mostFiles), ...(files.length > mostFiles && { more: files.length - mostFiles }) })
  const found: ReleaseFacts = Object.keys(pushed).length ? { pushed } : {}
  // 项目文件夹里是此刻的内容，不是点头那一版；推的是哪一笔、推成没有，副本里都看不出来。
  if ((await own(project, all.filter(one => !mine.includes(one)))).some(sending)) return { ...found, miss: { kind: 'moved' } }
  if (stale.size || none) return { ...found, miss: { kind: returning ? 'still' : 'unsent', branches: [...stale].map(short) } }
  if (mixed.size) return { ...found, miss: { kind: 'mixed', branches: [...mixed.keys()].map(short), ...told([...new Set((await Promise.all([...mixed.values()].map(more))).flat())]) } }
  if (pushes.length || moved.size || (!all.length && sends.length)) return found
  // 没有推代码，是传文件的：传的是副本里的内容，得还停在点头那一版上。
  const head = await text('rev-parse', '--verify', '-q', 'HEAD^{commit}'), kind = head && await kindOf(head)
  return kind && kind !== 'same' && kind !== 'added' ? { miss: { kind: 'moved', ...told(await more(head)) } } : {}
}

/** 这一份里到过哪几个分支。 */
async function visited({ git, copy, branch }: Step, tree: string) {
  const at = (...args: string[]) => git(['-C', tree, ...args]).then(out => out.trimEnd(), () => ''), folder = await at('rev-parse', '--absolute-git-dir')
  const log = folder && await readFile(join(folder, 'logs/HEAD'), 'utf8').catch(() => ''), now = (await at('symbolic-ref', '-q', 'HEAD')).replace(/^refs\/heads\//u, '')
  return [...new Set([...(tree === copy && branch ? [branch] : []), ...[...log.matchAll(/\tcheckout: moving from (\S+) to (\S+)$/gmu)].flatMap(([, a, b]) => [a!, b!]), ...(now ? [now] : [])])]
}
