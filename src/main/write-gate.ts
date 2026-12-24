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
