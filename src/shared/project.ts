/** 备份、草稿、立项命令与阶段展示共用的类型定义。 */

/** changed 是他看过以后内容又变了，这次不算；why 是写给人看的原因。 */
export type ProjectAnswer = { state: 'ok' } | { state: 'changed' } | { state: 'blocked' | 'failed'; why: string }

export type CommandKind = 'check' | 'release' | 'verify' | 'rollback'
/** 总负责写在项目里的几段命令。只执行他同意过、监控台另存的那一份。 */
export interface CommandsView {
  digest: string
  /** agreed 是他点过头；一段一段算，合回时只请他看「检查」那一段。was 是上次同意时的原文；第一次没有，没变的也没有。 */
  items: { kind: CommandKind; say: string; run: string; agreed: boolean; was?: string }[]
}

export const riskKinds = ['money', 'delete', 'downtime', 'message', 'secret', 'permission'] as const
export type RiskKind = typeof riskKinds[number]

/** 替他填进输入框的一段：原样是什么、从第几阶段的结果里来。没改过就能换掉、清掉。 */
export interface Filled { text: string; step?: number }
/** 存盘的草稿：字、说给谁、是不是只看不改，附件只记名字。重开后原样放回，绝不自动发出。 */
export interface SavedDraft { root: string; text: string; look?: boolean; aim?: { id: string; key: string; title?: string; task?: string; unread?: true; ask?: string; apart?: true; look: boolean; seen: readonly string[] }; aside?: true; quoted?: readonly (readonly [number, number])[]; filled?: Filled; files: string[]; /** 不确定有没有送到、放回来再发的那句原来的编号；他改了字就去掉。 */ letter?: string }

export interface BackupItem {
  id: string
  at: number
  /** day 每天一份；hand 他自己点的；upgrade 升级前；before 恢复前。 */
  kind: 'day' | 'hand' | 'upgrade' | 'before'
  /** 这份不能用的原因。 */
  bad?: string
}
export interface BackupsView {
  items: BackupItem[]
  /** 今天没备份成的原因。 */
  failed?: string
  /** 正在干活的项目：先停下才能恢复。 */
  busy: string[]
  /** 恢复以后对不上、又没有哪个群能写的，每条是一句话，不带句号：后来新建的项目，所属的群不显示的事。 */
  elsewhere?: string[]
}

export interface ProjectBridge {
  onChange(listener: () => void): () => void
  /** null 是没读出来，下面几个也一样。 */
  backups(): Promise<BackupsView | null>
  backupNow(): Promise<ProjectAnswer>
  /** 恢复到那一天；带 only 是只取回那一份。成了会重开监控台。 */
  restore(id: string, only?: string): Promise<ProjectAnswer>
  /** 说话框以外没写完的：立项的想法、修改意见、没答完的题。重开后放回去，绝不自动发出；里面的内容由那一处自己认，认不出就当没有。 */
  notes(): Promise<{ place: string; value: object }[] | null>
  /** 传 null 是清空。返回存上没有。 */
  saveNote(place: string, value: object | null): Promise<boolean>
}
