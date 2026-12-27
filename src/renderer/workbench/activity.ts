/** One durable session event the fold reads. Extra fields are ignored. */
export interface ActivityEvent {
  /** Event name. */
  readonly type: string
  /** Unix epoch milliseconds. */
  readonly time: number
  /** Event payload. */
  readonly data: unknown
}

/** One workflow step. An empty title uses the turn number or the waiting label. */
export interface ActivityStep {
  /** Stable row identity. */
  readonly id: string
  /** Model or user text. Empty when the shell should use a dictionary label. */
  readonly title: string
  /** Turn number used when `title` is empty and this step is a turn. */
  readonly turn?: number
  /** Row state. */
  readonly status: 'done' | 'active' | 'waiting' | 'error'
  /** Local clock `HH:mm`, present once the step has a timestamp. */
  readonly time?: string
  /** Detail line under the active step. */
  readonly detail?: 'writing' | 'editing'
  /** Path named by `detail`. */
  readonly path?: string
}

/** One execution-trace row. */
export interface ActivityTrace {
  /** Tool-call identity. */
  readonly id: string
  /** Tool name shown as the kind chip. */
  readonly kind: string
  /** Which dictionary template the shell uses. */
  readonly action: 'write' | 'edit' | 'todo' | 'call'
  /** File path, when the call names one. */
  readonly path?: string
  /** Edited line span, such as `18-42`. */
  readonly lines?: string
  /** Local clock `HH:mm:ss`. */
  readonly time: string
  /** Whether the matching result has arrived. */
  readonly status: 'running' | 'done' | 'error'
}

/** File the editor shows. */
export interface ActivityFile {
  /** Path from the tool call. */
  readonly path: string
  /** Path segments for the breadcrumb. */
  readonly crumbs: readonly string[]
  /** Short extension label. */
  readonly badge: string
  /** File text split into lines, capped for the pane. */
  readonly lines: readonly string[]
  /** 1-based lines marked as just written. */
  readonly annotated: readonly number[]
  /** 1-based cursor line. */
  readonly cursorLine: number
  /** 1-based cursor column. */
  readonly cursorColumn: number
}

/** Workbench projection of one event window. */
export interface ActivityModel {
  /** Steps. A session with no turns yet has one waiting step. */
  readonly steps: readonly ActivityStep[]
  /** Tool calls in log order, newest calls kept when the log is long. */
  readonly trace: readonly ActivityTrace[]
  /** Every written or edited file, in first-seen order. */
  readonly files: readonly ActivityFile[]
  /** Latest written file, absent before the first write or add-file. */
  readonly file: ActivityFile | null
}

/** Activity projection plus the composer's in-flight send state. */
export interface WorkbenchView extends ActivityModel {
  /** A prompt call is waiting for acceptance. */
  readonly sending: boolean
  /** The last prompt was refused or could not start. */
  readonly failed: boolean
  /** Session the official composer should bind, absent when none is open. */
  readonly sessionId?: string | undefined
}
