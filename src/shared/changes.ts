import type { CommandsView } from './project.ts'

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
  /** binary 不是文字；large 太大不显示；repo 是自带版本记录的文件夹（这三种 hunks 为空）；cut 只带了前面 maxChangeLines 行。 */
  state?: 'binary' | 'large' | 'repo' | 'cut'
}
export const maxChangeFiles = 500
export const maxChangeLines = 3000
export const maxCommitText = 2000
/**
 * ok 已经提交；changed 看过以后文件又变了；busy 群里或群外派到这个文件夹的活还在干；
 * locked 项目正被别的 Git 操作占着；identity 这台电脑的 Git 没设姓名邮箱；refused 项目自己的提交前检查没通过，detail 是它最后说的话；
 * empty 勾上的文件和上次提交没有差别；together 文件和同名文件夹互换了，paths 这些没勾上的要一起提交；failed 其余原因。
 */
export type CommitResult =
  | { state: 'ok'; sha: string }
  | { state: 'changed' | 'busy' | 'locked' | 'identity' | 'empty' | 'failed' }
  | { state: 'together'; paths: string[] }
  | { state: 'refused'; detail: string }
/** 副本里没入库、带不进项目的一个文件：differs 项目里同名的内容不一样，或那个位置放不下；secret 像存密码、密钥的；settings 助手的权限和设置；large 太大或太多；failed 读不了或复制失败；cache 带缓存标记的文件夹，里面分不清有没有手写的，整个不带。gone 表示合回还会把项目里原来那份删掉。 */
export interface LeftFile { path: string; why: 'differs' | 'secret' | 'settings' | 'large' | 'failed' | 'cache'; gone?: true }
/** 名单最多带这么多条，其余只给总数。 */
export const maxLeftFiles = 200
/**
 * 总指挥看过以后答应的：left 是名单的 mark，带不过去的不要了；stray 是原来那条分支上最后一次提交，先不带；branch 是项目现在的分支，就合到这里。名单或分支变了要重新问。
 * unchecked 是项目没有自动检查，他点了「这次不查，直接合」，只管这一次；former 是合到一起以后检查没了，他点了「用原来的检查再查」。
 */
export interface MergeAgreed { left?: string; stray?: string; branch?: string; unchecked?: true; former?: true }
/**
 * 把另开的一件事合回项目。ok 已经合回，合到的不是开工时的分支才带 branch，updated 是不再归版本管、项目里那份换成了副本里新内容的文件；moved 项目现在的 branch 不是开工时的 from，from 已经删掉就不带；empty 没有改动，paths 是副本里还没进项目的内容；changed 看过以后副本又变了；
 * busy 这件事还在干，或有人正在改群的文件夹；interrupted 上次做到一半被打断，还没接上，现在没人在干；conflict 两边改了同一处，paths 是这些文件；
 * overlap 群的文件夹里这些文件有没提交的改动，合回会盖掉；secret 这些文件像存密码、密钥的，要总指挥确认；
 * folder-missing 项目文件夹找不到了；copy-missing 副本文件夹找不到了；mismatch 项目文件夹不是开工时的那一份了，和副本对不上；nested 副本里这些文件夹自带版本记录，里面的内容合不进来；left 没入库的文件里有带不进项目的，要总指挥定；stray 副本换过分支，原来那条上还有没进项目的提交，也要他定，text 写着是哪条、涉及哪些文件；
 * kept 改动已经合进项目，但 paths 这些没能放回项目，副本留着；
 * no-branch 群的文件夹现在不在分支上，或有合并、变基没做完；locked、identity、refused、failed 同 CommitResult。
 * check 合并后的样子没过检查：failed 没通过，unrun 检查自己没跑起来，timeout 太久，stopped 被他停下，detail 是最后一段；
 * commands 检查的步骤他还没看过，要他看的是合并后的那一份，和项目里现在的不一定一样；no-check 项目没有自动检查，was 是本来有、合到一起以后却没有了的那条，here 是这件事删的，agreed 是他同意过、能照它再查。ok 带 check 时写明这次查过还是没查。
 */
export type MergeResult =
  | { state: 'ok'; sha: string; branch?: string; check?: 'passed' | 'skipped'; updated?: string[] }
  | { state: 'moved'; branch: string; from?: string }
  | { state: 'empty'; paths?: string[] }
  | { state: 'changed' | 'busy' | 'interrupted' | 'locked' | 'no-branch' | 'identity' | 'folder-missing' | 'copy-missing' | 'mismatch' | 'failed' }
  | { state: 'conflict' | 'overlap' | 'secret' | 'nested' | 'kept'; paths: string[] }
  | { state: 'left'; files: LeftFile[]; total: number; mark: string }
  | { state: 'stray'; text: string; tip: string }
  | { state: 'check'; why: 'failed' | 'unrun' | 'timeout' | 'stopped'; detail: string }
  | { state: 'commands'; commands: CommandsView }
  | { state: 'no-check'; was?: { run: string; say: string; here?: true; agreed?: true } }
  | { state: 'refused'; detail: string }
/**
 * 不要一件事的结果。true 删好了；false 没删成；folder-missing 项目文件夹找不到，也认不出副本是不是这件事的，没有删；
 * left 副本里这些还没进项目，会一起丢；unchecked 项目对不上或副本读不出来，没法核对。后两种看过后带着 mark 再来一次才删。
 */
export type DropResult = boolean | 'folder-missing' | { state: 'unchecked'; mark: string } | { state: 'left'; paths: string[]; total: number; mark: string }
/** 要总指挥看过才删的两种。 */
export type DropLeft = Extract<DropResult, { mark: string }>
