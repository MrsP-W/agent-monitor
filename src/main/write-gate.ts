/** 备份要复制时，先让正在写的记录写完，再让后来的等一等，免得几份记录对不上。 */
export class WriteGate {
  private readonly writing = new Set<Promise<unknown>>()
  private held: Promise<unknown> | undefined

  /** 包住一次存盘。里面不能再套一层：外面那次等里面的，里面那次等备份，备份又等外面的。 */
  async write<T>(work: () => Promise<T>): Promise<T> {
    while (this.held) await this.held
    const done = work()
    this.writing.add(done)
    try { return await done } finally { this.writing.delete(done) }
  }

  async still<T>(copy: () => Promise<T>): Promise<T> {
    while (this.held) await this.held
    const done = Promise.allSettled([...this.writing]).then(copy)
    this.held = done.catch(() => {}).then(() => { this.held = undefined })
    return done
  }
}

/** 全应用共用的一个。每一处写记录的最里面一层都用它包住，备份时才停得住。 */
export const recordWrites = new WriteGate()

/**
 * 删掉的项目：它的群、名下每件事和那次立项的编号。它们的记录只删不写，在途的活做完了也写不回来。
 * 要在 recordWrites 最里面那一层看它，看过再写。同一个文件夹重新立项时去掉。
 */
export const removedKeys = new Set<string>()
/** 从现在起不收这几个编号的记录，正在写的先等它写完：等到以后再删，就不会又冒出来。 */
export async function refuseWrites(keys: readonly string[]) {
  for (const key of keys) removedKeys.add(key)
  await recordWrites.still(async () => {})
}
