/** 首次缺少证据或后来出现明确冲突时，重放不能重新建立授权。 */
export function firstCwd(first: string | undefined, evidence: string | undefined): string {
  return first && (evidence === undefined || first === evidence) ? first : ''
}

export function directoryEvidence(value: unknown): string | undefined {
  return value === undefined ? undefined : typeof value === 'string' && value.startsWith('/') ? value : ''
}

interface Origin { offset: number; index: number; at: number; cwd: string; exec?: boolean; execParent?: string }

type SavedOrigin = [key: string, offset: number, directory: number, index: number, at: number, exec?: boolean, execParent?: string]

function normalizedDirectory(path: string) {
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return '/' + parts.join('/')
}

function withinDirectory(path: string, parent: string) {
  const child = normalizedDirectory(path), root = normalizedDirectory(parent)
  return root === '/' || child === root || child.startsWith(root + '/')
}

export function executionDirectory(envelope: unknown, payload: unknown) {
  const parent = directoryEvidence(envelope), cwd = directoryEvidence(payload)
  if (cwd === undefined) return parent
  if (parent === undefined) return cwd
  return parent && cwd && withinDirectory(cwd, parent) ? cwd : ''
}

/** 单个日志读取器的授权依据，独立于展示目录；调用、消息和卡片沿用第一次出现的位置。 */
export class SourceDirectories {
  verified = ''
  record = ''
  explicit: string | undefined
  private origins = new Map<string, Origin>()
  private messageKey: string | undefined
  private messageKeys = new WeakMap<object, string>()
  private callMessages = new Map<string, string>()
  private missing = false
  private packed: { directories: string[]; rows: string } | undefined

  /** 结束后的索引按行收存。保留原对象上的消息绑定，续写或重新核对授权时还原。 */
  compact() {
    if (this.origins.size < 32) return
    const directories = new Map<string, number>()
    const rows = Array.from(this.origins, ([key, o]): SavedOrigin => {
      if (!directories.has(o.cwd)) directories.set(o.cwd, directories.size)
      const row: SavedOrigin = [key, o.offset, directories.get(o.cwd)!, o.index, o.at]
      if (o.exec !== undefined) row[5] = o.exec
      if (o.execParent !== undefined) row[6] = o.execParent
      return row
    })
    this.packed = { directories: [...directories.keys()], rows: JSON.stringify([rows, [...this.callMessages]]) }
    this.origins.clear()
    this.callMessages.clear()
  }

  private restore() {
    if (!this.packed) return
    const [rows, calls]: [SavedOrigin[], [string, string][]] = JSON.parse(this.packed.rows)
    for (const [key, offset, directory, index, at, exec, execParent] of rows) {
      this.origins.set(key, { offset, cwd: this.packed.directories[directory]!, index, at,
        ...(exec !== undefined && { exec }), ...(execParent !== undefined && { execParent }) })
    }
    this.callMessages = new Map(calls)
    this.packed = undefined
  }

  message(key: string, offset: number) {
    this.record = this.origin(key, offset).cwd
    this.messageKey = key
  }

  call(id: string, offset: number, index = 0, at = 0) {
    this.restore()
    if (this.messageKey && !this.callMessages.has(id)) this.callMessages.set(id, this.messageKey)
    return this.origin('call:' + id, offset, index, at)
  }

  codexCall(id: string, offset: number, kind: 'command' | 'execution' | 'other') {
    this.restore()
    const known = this.origins.get('call:' + id)
    if (!known) {
      const origin = this.call(id, offset)
      origin.exec = kind !== 'other'
      return origin
    }
    // 执行事件可核实更具体的工作目录。保留原始路径供主进程判敏和核实真实路径。
    if (kind === 'execution' && known.exec && known.cwd && this.explicit && this.explicit !== known.cwd) {
      if (withinDirectory(this.explicit, known.cwd)) {
        known.execParent ??= known.cwd
        known.cwd = this.explicit
      } else known.cwd = ''
    } else if (known.execParent && this.explicit === known.execParent && kind !== 'command') {
      known.cwd = ''
    }
    return this.call(id, offset)
  }

  bind<T extends object>(row: T): T {
    if (this.messageKey) this.messageKeys.set(row, this.messageKey)
    return row
  }

  /** 同一行换了一份对象时，沿用原来的归属。 */
  rebind<T extends object>(from: object, to: T): T {
    const key = this.messageKeys.get(from)
    if (key) this.messageKeys.set(to, key)
    return to
  }

  /** 已发布的行也要反映后来出现的明确冲突，保留上一份快照的值。 */
  checked<T extends {sourceCwd?: string; callId?: string | undefined}>(row: T): T {
    if (!row.sourceCwd) return row
    this.restore()
    const agrees = (key: string | undefined) => {
      const origin = key && this.origins.get(key)
      return !origin || origin.cwd === row.sourceCwd
    }
    if (agrees(this.messageKeys.get(row)) && agrees(row.callId && this.callMessages.get(row.callId))) {
      const call = row.callId ? this.origins.get('call:' + row.callId) : undefined
      if (!call || call.cwd === row.sourceCwd) return row
      if (call.execParent && call.cwd && withinDirectory(call.cwd, row.sourceCwd)) return {...row, sourceCwd: call.cwd}
    }
    const copy = {...row}
    delete copy.sourceCwd
    return copy
  }

  observe(value: unknown, sessionDirectory = true) {
    this.messageKey = undefined
    const evidence = directoryEvidence(value)
    if (sessionDirectory && evidence !== undefined) {
      this.verified = evidence
      this.missing = !evidence
    }
    this.explicit = evidence ?? (this.missing ? '' : undefined)
    this.record = this.explicit ?? this.verified
  }

  gap() {
    this.verified = ''
    this.missing = true
    this.observe(undefined)
  }

  origin(key: string, offset: number, index = 0, at = 0) {
    this.restore()
    let origin = this.origins.get(key)
    if (!origin) {
      origin = {offset, index, at, cwd: this.record}
      this.origins.set(key, origin)
    } else {
      // 命令定义在原目录重放时，已核实的执行子目录继续有效。
      if (!origin.execParent || origin.execParent !== this.explicit) origin.cwd = firstCwd(origin.cwd, this.explicit)
      if (!origin.at && at) origin.at = at
    }
    return origin
  }

  copy() {
    const copy = new SourceDirectories()
    copy.verified = this.verified
    copy.missing = this.missing
    if (this.packed) {
      copy.packed = this.packed
      return copy
    }
    copy.callMessages = new Map(this.callMessages)
    copy.origins = new Map(Array.from(this.origins, ([key, origin]) => [key, {...origin}]))
    return copy
  }
}

/** 按字节偏移保存连续扫描中出现的目录变更，缺口也作为一次变更。 */
export class DirectoryHistory {
  private changes: {offset: number; cwd: string}[] = []

  add(offset: number, cwd: string) {
    if (cwd !== (this.changes.at(-1)?.cwd ?? '')) this.changes.push({offset, cwd})
  }

  before(offset: number) {
    return this.changes.findLast(change => change.offset < offset)?.cwd ?? ''
  }
}
