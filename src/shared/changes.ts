/** 群里「看改动」这一页的数据。全部由监控台直接问 Git，不调模型；只有 commitChanges 会写仓库。 */
export interface ChangeFile {
  /** 相对仓库根目录；改名时是新名字。 */
  path: string
  /** 只有改名时有：原来的名字。 */
  from?: string
  kind: 'added' | 'edited' | 'deleted' | 'renamed'
  /** 加了、删了几行；图片等不是文字的、或太大没数的为空。 */
  added?: number
  removed?: number
  /** 名字像存密码、密钥的文件（.env、证书等），提交时默认不勾。 */
  secret?: true
}
export interface ChangeCommit {
  sha: string
  /** 提交说明的第一行。 */
  title: string
  at: number
  files: ChangeFile[]
}
/** 同一个仓库的一份文件夹：主文件夹或它的一个工作树。 */
export interface ChangePlace {
  /** 完整路径。 */
  id: string
  /** 群自己的那个文件夹。 */
  main?: true
  /** 当前分支；没在分支上时为空。 */
  branch?: string
  /** 还没提交的改动，含新文件；按路径排。 */
  files: ChangeFile[]
  /** files 超过 maxChangeFiles 时只带前面这些，这里是总数。 */
  total?: number
  /** files 这一刻的样子。提交时带回来，中间又变过就不提交。 */
  stamp: string
  /** 现在这件事开始以后（没有进行中的事或晚于今天零点时，从今天零点算）的提交，新的在前，最多 30 个。工作树只列主文件夹所在分支还没有的。 */
  commits: ChangeCommit[]
}
export interface ChangesSnapshot {
  at: number
  /** 主文件夹在最前，其余按最近有动静排；没有改动也没有提交的工作树不列，主文件夹总在。 */
  places: ChangePlace[]
}
/** 一行：kind 为 same 时两个行号都有，added 只有 now，removed 只有 was。 */
export interface ChangeLine { kind: 'same' | 'added' | 'removed'; text: string; was?: number; now?: number }
export interface ChangeText {
  /** 每段是连在一起的若干行，段与段之间省略了没变的内容。 */
  hunks: ChangeLine[][]
  /** binary 不是文字；large 太大不显示（这两种 hunks 为空）；cut 只带了前面 maxChangeLines 行。 */
  state?: 'binary' | 'large' | 'cut'
}
export const maxChangeFiles = 500
export const maxChangeLines = 3000
export const maxCommitText = 2000
/**
 * ok 已经提交；changed 看过以后文件又变了；busy 群里或群外派到这个文件夹的活还在干；
 * identity 这台电脑的 Git 没设姓名邮箱；refused 项目自己的提交前检查没通过，detail 是它最后说的话；failed 其余原因。
 */
export type CommitResult =
  | { state: 'ok'; sha: string }
  | { state: 'changed' | 'busy' | 'identity' | 'failed' }
  | { state: 'refused'; detail: string }
/**
 * 把另开的一件事合回项目。ok 已经合回；empty 没有改动；changed 看过以后副本又变了；busy 这件事还在干，或有人正在改群的文件夹；
 * conflict 两边改了同一处，paths 是这些文件；overlap 群的文件夹里这些文件有没提交的改动，合回会盖掉；
 * secret 这些文件像存密码、密钥的，要总指挥确认；no-branch 群的文件夹现在不在分支上，或有合并、变基没做完；
 * identity、refused、failed 同 CommitResult。
 */
export type MergeResult =
  | { state: 'ok'; sha: string }
  | { state: 'empty' | 'changed' | 'busy' | 'no-branch' | 'identity' | 'failed' }
  | { state: 'conflict' | 'overlap' | 'secret'; paths: string[] }
  | { state: 'refused'; detail: string }
